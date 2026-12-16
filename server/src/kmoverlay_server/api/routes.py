"""Endpoints of the `/v1` API."""

import json
import logging
import time
from collections.abc import AsyncIterator, Callable, Iterator, Sequence
from contextlib import asynccontextmanager, contextmanager
from dataclasses import dataclass
from http import HTTPStatus
from typing import Annotated, Any

from fastapi import APIRouter, Depends, File, Form, Request, Response, UploadFile
from PIL import Image
from pydantic import ValidationError
from starlette.concurrency import run_in_threadpool

from kmoverlay_server.api.auth import create_token_dependency
from kmoverlay_server.api.errors import INVALID_REQUEST_CODE, ApiError
from kmoverlay_server.api.images import (
    UploadedImage,
    encode_patch_webp_base64,
    encode_webp_base64,
    read_uploaded_image,
)
from kmoverlay_server.api.schemas import (
    HealthResponse,
    ImageResult,
    LookupRequest,
    Output,
    Patch,
    Region,
    TranslateOptions,
    TranslateResponse,
    TranslateTextRequest,
    TranslateTextResponse,
)
from kmoverlay_server.job_queue import (
    PRIORITY_PREFETCH,
    PRIORITY_TEXT,
    PRIORITY_VISIBLE,
    AbandonedJobError,
    EveryoneLeft,
    PriorityGate,
    QueueFullError,
    SharedJobs,
)
from kmoverlay_server.pipeline.page_pipeline import PagePipeline, PageResult, PipelineOptions
from kmoverlay_server.pipeline.translators import TranslatorError
from kmoverlay_server.result_cache import MemoryResultCache, ResultCache
from kmoverlay_server.settings import ServerSettings

TOO_MANY_IMAGES_CODE = "too-many-images"
TRANSLATOR_UNAVAILABLE_CODE = "translator-unavailable"
QUEUE_FULL_CODE = "queue-full"
QUEUE_FULL_MESSAGE = "Muitas páginas na fila; tente de novo em instantes."
# Nginx convention for "the client went away"; nobody reads the answer anyway.
CLIENT_CLOSED_REQUEST = 499
JSON_MEDIA_TYPE = "application/json"
PRIORITIES = {"visible": PRIORITY_VISIBLE, "prefetch": PRIORITY_PREFETCH}
TEXT_PRIORITIES = {"visible": PRIORITY_TEXT, "prefetch": PRIORITY_PREFETCH}
# Page texts remembered by the server (the extension keeps its own copy on disk).
TEXT_MEMORY_SIZE = 20_000
NOT_CACHED_CODE = "not-cached"
NOT_CACHED_MESSAGE = "Estas imagens ainda não foram traduzidas com estas opções."
INVALID_OPTIONS_MESSAGE = "As opções não seguem o contrato da API."
INVALID_CONTEXT_MESSAGE = (
    "Só a primeira e a última fatia de uma tira podem ir como contexto, "
    "e ao menos uma imagem precisa ser traduzida."
)
# Height of a context slice that is read, in widths of the strip: enough for
# the largest balloons cut at the edge.
CONTEXT_BAND_WIDTHS = 2.0
MILLISECONDS_PER_SECOND = 1000
# Pixels kept around each changed area, so the smoothed edges of the letters are not cut.
PATCH_MARGIN = 2

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class StageGates:
    """One gate per piece of hardware, so the stages of different requests overlap."""

    reader: PriorityGate
    """The OCR, which uses every processor core."""
    translator: PriorityGate
    """The translation model, alone on the graphics card."""


def create_api_router(
    settings: ServerSettings, pipeline: PagePipeline[Any], cache: ResultCache
) -> APIRouter:
    """Builds the `/v1` routes; every one of them requires the token."""
    router = APIRouter(
        prefix="/v1", dependencies=[Depends(create_token_dependency(settings.token))]
    )
    gates = StageGates(reader=PriorityGate(), translator=PriorityGate())
    jobs = SharedJobs[bytes]()
    text_memory = MemoryResultCache[str](TEXT_MEMORY_SIZE)

    @router.get("/health")
    async def health() -> HealthResponse:
        return HealthResponse(
            status="ok",
            gpu_name=pipeline.gpu_name,
            models_loaded=pipeline.models_loaded,
            translator=pipeline.translator_name,
            pipeline_version=pipeline.version,
        )

    @router.post("/translate", response_model=TranslateResponse)
    async def translate(
        request: Request,
        images: Annotated[list[UploadFile], File()],
        options: Annotated[str, Form()],
    ) -> Response:
        parsed_options = parse_options(options)
        check_image_count(len(images), settings.max_images_per_request)
        check_context_indexes(parsed_options, len(images))
        uploaded = [
            await read_uploaded_image(upload, settings.max_image_bytes, settings.max_image_pixels)
            for upload in images
        ]
        key = cache_key([image.sha256 for image in uploaded], parsed_options, pipeline.version)
        cached = cache.get(key)
        if cached is not None:
            return json_response(cached)

        async def produce(everyone_left: EveryoneLeft) -> bytes:
            return await translate_request(
                pipeline, cache, gates, key, uploaded, parsed_options, everyone_left
            )

        try:
            with translation_errors():
                body = await jobs.run(key, request, produce)
        except AbandonedJobError:
            return Response(status_code=CLIENT_CLOSED_REQUEST)
        return json_response(body)

    @router.post("/translate-text", response_model=TranslateTextResponse)
    async def translate_text(request: Request, body: TranslateTextRequest) -> Response:
        started = time.perf_counter()
        version = pipeline.text_version
        keys = [
            text_cache_key(version, body.source_lang, body.target_lang, text) for text in body.texts
        ]
        known = {key: value for key in keys if (value := text_memory.get(key)) is not None}
        # Each text once, in page order: the translator uses the neighbors as context.
        missing = list(
            dict.fromkeys(
                text for text, key in zip(body.texts, keys, strict=True) if key not in known
            )
        )
        if missing:
            with translation_errors():
                async with gates.translator.turn(TEXT_PRIORITIES[body.priority]):
                    if await request.is_disconnected():
                        return Response(status_code=CLIENT_CLOSED_REQUEST)
                    fresh = await run_in_threadpool(
                        pipeline.translate_texts, missing, body.source_lang, body.target_lang
                    )
            for text, translation in zip(missing, fresh, strict=True):
                key = text_cache_key(version, body.source_lang, body.target_lang, text)
                text_memory.put(key, translation)
                known[key] = translation
        total = elapsed_ms(started)
        logger.info(
            "%d texto(s) em %d ms (%d traduzido(s) agora)", len(body.texts), total, len(missing)
        )
        answer = TranslateTextResponse(
            text_version=version,
            translations=[known[key] for key in keys],
            timings_ms={"total": total},
        )
        return json_response(answer.model_dump_json().encode("utf-8"))

    @router.post("/lookup", response_model=TranslateResponse)
    async def lookup(request: LookupRequest) -> Response:
        check_image_count(len(request.image_sha256s), settings.max_images_per_request)
        cached = cache.get(cache_key(request.image_sha256s, request.options, pipeline.version))
        if cached is None:
            raise ApiError(HTTPStatus.NOT_FOUND, NOT_CACHED_CODE, NOT_CACHED_MESSAGE)
        return json_response(cached)

    return router


@contextmanager
def translation_errors() -> Iterator[None]:
    """Turns a full queue and an unavailable translator into the errors of the contract."""
    try:
        yield
    except QueueFullError as error:
        raise ApiError(HTTPStatus.TOO_MANY_REQUESTS, QUEUE_FULL_CODE, QUEUE_FULL_MESSAGE) from error
    except TranslatorError as error:
        raise ApiError(
            HTTPStatus.SERVICE_UNAVAILABLE, TRANSLATOR_UNAVAILABLE_CODE, str(error)
        ) from error


def text_cache_key(version: str, source_language: str, target_language: str, text: str) -> str:
    """Key of one page text: the same text keeps its translation wherever it appears."""
    return json.dumps([version, source_language, target_language, text], ensure_ascii=False)


def json_response(body: bytes) -> Response:
    """Sends cached JSON as it is, without decoding and encoding it again."""
    return Response(content=body, media_type=JSON_MEDIA_TYPE)


def parse_options(raw: str) -> TranslateOptions:
    """Parses the `options` form field (JSON).

    Raises:
        ApiError: 422 when it is not valid JSON or does not follow the contract.
    """
    try:
        return TranslateOptions.model_validate_json(raw)
    except ValidationError as error:
        raise ApiError(
            HTTPStatus.UNPROCESSABLE_ENTITY, INVALID_REQUEST_CODE, INVALID_OPTIONS_MESSAGE
        ) from error


def check_image_count(count: int, maximum: int) -> None:
    """Raises a 413 `ApiError` when a request carries more images than allowed."""
    if count > maximum:
        raise ApiError(
            HTTPStatus.REQUEST_ENTITY_TOO_LARGE,
            TOO_MANY_IMAGES_CODE,
            f"Envie no máximo {maximum} imagens por vez.",
        )


def check_context_indexes(options: TranslateOptions, image_count: int) -> None:
    """Raises a 422 `ApiError` unless the context slices are the ends of a strip."""
    indexes = set(options.context_indexes)
    valid = (
        len(indexes) == len(options.context_indexes)
        and indexes <= {0, image_count - 1}
        and len(indexes) < image_count
        and (not indexes or options.reading_direction == "strip")
    )
    if not valid:
        raise ApiError(
            HTTPStatus.UNPROCESSABLE_ENTITY, INVALID_REQUEST_CODE, INVALID_CONTEXT_MESSAGE
        )


def cache_key(
    image_sha256s: Sequence[str], options: TranslateOptions, pipeline_version: str
) -> str:
    """Key of a result: the original images, the options that change it and the pipeline version."""
    return json.dumps(
        {
            "images": list(image_sha256s),
            "options": options.cache_fields(),
            "pipeline": pipeline_version,
        },
        sort_keys=True,
        separators=(",", ":"),
    )


async def translate_request(
    pipeline: PagePipeline[Any],
    cache: ResultCache,
    gates: StageGates,
    key: str,
    uploaded: Sequence[UploadedImage],
    options: TranslateOptions,
    everyone_left: EveryoneLeft,
) -> bytes:
    """Runs the stages of a request, each behind the gate of its hardware, and caches the answer.

    The OCR of one request thus runs while the model translates another.

    Raises:
        AbandonedJobError: when every reader left before a stage began.
        QueueFullError: when too many requests wait for a stage.
        TranslatorError: when the translator fails.
    """
    cached = cache.get(key)
    if cached is not None:
        # An identical request finished while this one was being received.
        return cached
    started = time.perf_counter()
    timings: dict[str, int] = {}
    priority = PRIORITIES[options.priority]
    pipeline_options = to_pipeline_options(options)
    images = pipeline_images(uploaded, options.context_indexes)
    async with stage_turn(gates.reader, priority, everyone_left):
        work = await timed(timings, "read", pipeline.read, images, pipeline_options)
    async with stage_turn(gates.translator, priority, everyone_left):
        work = await timed(timings, "translate", pipeline.translate_text, work, pipeline_options)
    # Drawing takes a fraction of a second: it does not wait for the OCR of other requests.
    results = await timed(
        timings, "render", render_results, pipeline, work, uploaded, pipeline_options, options
    )
    timings["total"] = elapsed_ms(started)
    log_timings(len(uploaded), timings)
    body = (
        TranslateResponse(pipeline_version=pipeline.version, results=results, timings_ms=timings)
        .model_dump_json()
        .encode("utf-8")
    )
    cache.put(key, body)
    return body


@asynccontextmanager
async def stage_turn(
    gate: PriorityGate, priority: int, everyone_left: EveryoneLeft
) -> AsyncIterator[None]:
    """The turn of a stage, unless the readers scrolled away or closed the page meanwhile.

    Raises:
        AbandonedJobError: when nobody waits for the result anymore.
    """
    async with gate.turn(priority):
        if await everyone_left():
            raise AbandonedJobError
        yield


async def timed[Result](
    timings: dict[str, int], stage: str, function: Callable[..., Result], *arguments: Any
) -> Result:
    """Runs a blocking stage in a worker thread, so the server keeps answering meanwhile."""
    started = time.perf_counter()
    result = await run_in_threadpool(function, *arguments)
    timings[stage] = elapsed_ms(started)
    return result


def pipeline_images(
    uploaded: Sequence[UploadedImage], context_indexes: Sequence[int]
) -> list[Image.Image]:
    """The images for the pipeline; a context slice keeps only the band next to the strip."""
    images = []
    for index, image in enumerate(uploaded):
        picture = image.image
        if index in context_indexes:
            band = min(picture.height, round(picture.width * CONTEXT_BAND_WIDTHS))
            # The first image is above the strip (its bottom matters), the last one below it.
            top = picture.height - band if index == 0 else 0
            picture = picture.crop((0, top, picture.width, top + band))
        images.append(picture)
    return images


def render_results(
    pipeline: PagePipeline[Any],
    work: Any,
    uploaded: Sequence[UploadedImage],
    pipeline_options: PipelineOptions,
    options: TranslateOptions,
) -> list[ImageResult]:
    """Writes the translations and encodes the results in the format of the contract."""
    page_results = pipeline.render(work, pipeline_options)
    return [
        context_result(image)
        if index in options.context_indexes
        else to_image_result(image, result, options.output)
        for index, (image, result) in enumerate(zip(uploaded, page_results, strict=True))
    ]


def context_result(image: UploadedImage) -> ImageResult:
    """A context slice gets nothing: it is translated as a target in another request."""
    return ImageResult(
        image_sha256=image.sha256, width=image.image.width, height=image.image.height, regions=[]
    )


def elapsed_ms(started: float) -> int:
    return round((time.perf_counter() - started) * MILLISECONDS_PER_SECOND)


def log_timings(image_count: int, timings: dict[str, int]) -> None:
    """One line per translation, without any text of the pages."""
    logger.info(
        "%d imagem(ns) em %d ms (leitura %d ms, tradução %d ms, desenho %d ms)",
        image_count,
        timings["total"],
        timings["read"],
        timings["translate"],
        timings["render"],
    )


def to_pipeline_options(options: TranslateOptions) -> PipelineOptions:
    """Converts API options into what the pipeline needs."""
    return PipelineOptions(
        source_language=options.source_lang,
        target_language=options.target_lang,
        reading_direction=options.reading_direction,
        render_image=options.output != "regions",
    )


def to_image_result(image: UploadedImage, result: PageResult, output: Output) -> ImageResult:
    """Converts a pipeline result into the response format."""
    whole = output == "image" and result.image is not None
    return ImageResult(
        image_sha256=image.sha256,
        width=image.image.width,
        height=image.image.height,
        image_webp_base64=encode_webp_base64(result.image) if whole else None,
        regions=[
            Region(
                polygon=list(region.polygon),
                source_text=region.source_text,
                translated_text=region.translated_text,
            )
            for region in result.regions
        ],
        patches=to_patches(result) if output == "patches" else [],
    )


def to_patches(result: PageResult) -> list[Patch]:
    """Crops each changed area (with a small margin) out of the translated picture."""
    if result.image is None:
        return []
    patches = []
    for area in result.changed_areas:
        left = max(0, area[0] - PATCH_MARGIN)
        top = max(0, area[1] - PATCH_MARGIN)
        right = min(result.image.width, area[2] + PATCH_MARGIN)
        bottom = min(result.image.height, area[3] + PATCH_MARGIN)
        if right <= left or bottom <= top:
            continue
        patches.append(
            Patch(
                x=left,
                y=top,
                width=right - left,
                height=bottom - top,
                image_webp_base64=encode_patch_webp_base64(
                    result.image.crop((left, top, right, bottom))
                ),
            )
        )
    return patches
