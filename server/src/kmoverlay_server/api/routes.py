"""Endpoints of the `/v1` API."""

import json
import logging
import time
from collections.abc import Callable, Sequence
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
)
from kmoverlay_server.job_queue import (
    PRIORITY_PREFETCH,
    PRIORITY_VISIBLE,
    PriorityGate,
    QueueFullError,
)
from kmoverlay_server.pipeline.page_pipeline import PagePipeline, PageResult, PipelineOptions
from kmoverlay_server.pipeline.translators import TranslatorError
from kmoverlay_server.result_cache import ResultCache
from kmoverlay_server.settings import ServerSettings

TOO_MANY_IMAGES_CODE = "too-many-images"
TRANSLATOR_UNAVAILABLE_CODE = "translator-unavailable"
QUEUE_FULL_CODE = "queue-full"
QUEUE_FULL_MESSAGE = "Muitas páginas na fila; tente de novo em instantes."
# Nginx convention for "the client went away"; nobody reads the answer anyway.
CLIENT_CLOSED_REQUEST = 499
JSON_MEDIA_TYPE = "application/json"
PRIORITIES = {"visible": PRIORITY_VISIBLE, "prefetch": PRIORITY_PREFETCH}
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


def create_api_router(
    settings: ServerSettings, pipeline: PagePipeline[Any], cache: ResultCache
) -> APIRouter:
    """Builds the `/v1` routes; every one of them requires the token."""
    router = APIRouter(
        prefix="/v1", dependencies=[Depends(create_token_dependency(settings.token))]
    )
    # One job at a time, because the models share a single GPU; pages on screen go first.
    gate = PriorityGate()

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
        started = time.perf_counter()
        timings: dict[str, int] = {}
        try:
            async with gate.turn(PRIORITIES[parsed_options.priority]):
                # The reader scrolled away or the page closed while this waited.
                if await request.is_disconnected():
                    return Response(status_code=CLIENT_CLOSED_REQUEST)
                results = await run_stages(pipeline, uploaded, parsed_options, timings)
        except QueueFullError as error:
            raise ApiError(
                HTTPStatus.TOO_MANY_REQUESTS, QUEUE_FULL_CODE, QUEUE_FULL_MESSAGE
            ) from error
        except TranslatorError as error:
            raise ApiError(
                HTTPStatus.SERVICE_UNAVAILABLE, TRANSLATOR_UNAVAILABLE_CODE, str(error)
            ) from error
        timings["total"] = elapsed_ms(started)
        log_timings(len(uploaded), timings)
        body = (
            TranslateResponse(
                pipeline_version=pipeline.version, results=results, timings_ms=timings
            )
            .model_dump_json()
            .encode("utf-8")
        )
        cache.put(key, body)
        return json_response(body)

    @router.post("/lookup", response_model=TranslateResponse)
    async def lookup(request: LookupRequest) -> Response:
        check_image_count(len(request.image_sha256s), settings.max_images_per_request)
        cached = cache.get(cache_key(request.image_sha256s, request.options, pipeline.version))
        if cached is None:
            raise ApiError(HTTPStatus.NOT_FOUND, NOT_CACHED_CODE, NOT_CACHED_MESSAGE)
        return json_response(cached)

    return router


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


async def run_stages(
    pipeline: PagePipeline[Any],
    uploaded: Sequence[UploadedImage],
    options: TranslateOptions,
    timings: dict[str, int],
) -> list[ImageResult]:
    """Runs each stage of the pipeline in a worker thread and records how long it took."""
    pipeline_options = to_pipeline_options(options)
    images = pipeline_images(uploaded, options.context_indexes)
    work = await timed(timings, "read", pipeline.read, images, pipeline_options)
    work = await timed(timings, "translate", pipeline.translate_text, work, pipeline_options)
    return await timed(
        timings,
        "render",
        render_results,
        pipeline,
        work,
        uploaded,
        pipeline_options,
        options,
    )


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
