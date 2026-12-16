import base64
import hashlib
import io
import json
import threading
import time
from collections.abc import Callable, Sequence
from concurrent.futures import ThreadPoolExecutor
from typing import Any

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from kmoverlay_server.pipeline.demo_pipeline import (
    ACCENT_COLOR,
    BANNER_TEXT,
    DEMO_PIPELINE_VERSION,
    MIN_BANNER_HEIGHT,
)
from kmoverlay_server.pipeline.page_pipeline import PipelineOptions
from kmoverlay_server.pipeline.translators import TranslatorError
from kmoverlay_server.settings import ServerSettings
from tests.conftest import TEST_TOKEN, CountingPipeline, make_client, png_bytes

OPTIONS = {"source_lang": "en", "target_lang": "pt-BR"}
COLOR_TOLERANCE = 12
# Longest wait for the server threads in the concurrency tests.
WAIT_SECONDS = 5


def translate(
    client: TestClient,
    headers: dict[str, str],
    images: Sequence[bytes],
    options: dict[str, Any] | str = OPTIONS,
) -> Any:
    files = [
        ("images", (f"page-{index}.png", data, "image/png")) for index, data in enumerate(images)
    ]
    raw_options = options if isinstance(options, str) else json.dumps(options)
    return client.post("/v1/translate", headers=headers, files=files, data={"options": raw_options})


def error_code(response: Any) -> str:
    return response.json()["error"]["code"]


def test_every_endpoint_requires_the_token(client: TestClient) -> None:
    response = client.get("/v1/health")

    assert response.status_code == 401
    assert response.json() == {
        "error": {"code": "unauthorized", "message": "Token ausente ou inválido."}
    }
    assert client.get("/v1/health", headers={"Authorization": "Bearer wrong"}).status_code == 401
    assert client.post("/v1/lookup", json={}).status_code == 401
    assert client.post("/v1/translate-text", json={}).status_code == 401


def test_health_reports_the_pipeline(client: TestClient, auth_headers: dict[str, str]) -> None:
    response = client.get("/v1/health", headers=auth_headers)

    assert response.status_code == 200
    assert response.json() == {
        "status": "ok",
        "gpu_name": None,
        "models_loaded": False,
        "translator": "demo",
        "pipeline_version": DEMO_PIPELINE_VERSION,
    }


def test_unknown_host_names_are_refused(client: TestClient, auth_headers: dict[str, str]) -> None:
    response = client.get("/v1/health", headers={**auth_headers, "Host": "evil.example"})

    assert response.status_code == 400


def test_answers_carry_no_cors_headers(client: TestClient, auth_headers: dict[str, str]) -> None:
    response = client.get("/v1/health", headers={**auth_headers, "Origin": "https://evil.example"})

    assert "access-control-allow-origin" not in response.headers


def test_translate_returns_the_marked_image(
    client: TestClient, auth_headers: dict[str, str]
) -> None:
    original = png_bytes(200, 300)

    response = translate(client, auth_headers, [original])

    assert response.status_code == 200
    body = response.json()
    assert body["pipeline_version"] == DEMO_PIPELINE_VERSION
    assert set(body["timings_ms"]) == {"read", "translate", "render", "total"}
    [result] = body["results"]
    assert result["image_sha256"] == hashlib.sha256(original).hexdigest()
    assert result["regions"][0]["translated_text"] == BANNER_TEXT
    image = Image.open(io.BytesIO(base64.b64decode(result["image_webp_base64"])))
    assert image.format == "WEBP"
    assert image.size == (200, 300)
    pixel = image.convert("RGB").getpixel((100, 5))
    assert all(
        abs(channel - expected) <= COLOR_TOLERANCE
        for channel, expected in zip(pixel, ACCENT_COLOR, strict=True)
    )


def test_translate_can_return_only_the_regions(
    client: TestClient, auth_headers: dict[str, str]
) -> None:
    response = translate(client, auth_headers, [png_bytes()], {**OPTIONS, "output": "regions"})

    [result] = response.json()["results"]
    assert result["image_webp_base64"] is None
    # A 300 px tall image gets the minimum banner height.
    assert result["regions"][0]["polygon"][2] == [200, MIN_BANNER_HEIGHT]


def test_patches_hold_only_the_changed_parts(
    client: TestClient, auth_headers: dict[str, str]
) -> None:
    response = translate(
        client, auth_headers, [png_bytes(200, 300)], {**OPTIONS, "output": "patches"}
    )

    [result] = response.json()["results"]
    assert (result["width"], result["height"]) == (200, 300)
    assert result["image_webp_base64"] is None
    # The demo changes the banner and the three other sides of the border.
    assert len(result["patches"]) == 4
    banner = result["patches"][0]
    assert (banner["x"], banner["y"], banner["width"]) == (0, 0, 200)
    for patch in result["patches"]:
        picture = Image.open(io.BytesIO(base64.b64decode(patch["image_webp_base64"])))
        assert picture.size == (patch["width"], patch["height"])
        assert patch["x"] + patch["width"] <= 200 and patch["y"] + patch["height"] <= 300
    pixel = Image.open(io.BytesIO(base64.b64decode(banner["image_webp_base64"]))).getpixel((100, 5))
    assert pixel[:3] == ACCENT_COLOR


def test_strip_slices_keep_their_order(client: TestClient, auth_headers: dict[str, str]) -> None:
    slices = [png_bytes(200, 300, (250, 250, 250)), png_bytes(200, 400, (10, 10, 10))]

    response = translate(client, auth_headers, slices, {**OPTIONS, "reading_direction": "strip"})

    hashes = [result["image_sha256"] for result in response.json()["results"]]
    assert hashes == [hashlib.sha256(data).hexdigest() for data in slices]


class RecordingPipeline(CountingPipeline):
    """Remembers the size of the images each request gave to the pipeline."""

    def __init__(self) -> None:
        super().__init__()
        self.sizes: list[tuple[int, int]] = []

    def read(
        self, images: Sequence[Image.Image], options: PipelineOptions
    ) -> tuple[Image.Image, ...]:
        self.sizes.extend(image.size for image in images)
        return super().read(images, options)


def test_context_slices_are_cut_to_the_edge_and_come_back_empty(
    auth_headers: dict[str, str],
) -> None:
    pipeline = RecordingPipeline()
    client = make_client(ServerSettings(token=TEST_TOKEN), pipeline)
    slices = [png_bytes(100, 1000), png_bytes(100, 300), png_bytes(100, 150)]
    options = {
        **OPTIONS,
        "reading_direction": "strip",
        "output": "patches",
        "context_indexes": [0, 2],
    }

    response = translate(client, auth_headers, slices, options)

    above, target, below = response.json()["results"]
    # A band two widths tall; a short slice goes whole.
    assert pipeline.sizes == [(100, 200), (100, 300), (100, 150)]
    assert (above["height"], above["patches"], above["regions"]) == (1000, [], [])
    assert (below["patches"], below["regions"]) == ([], [])
    assert target["patches"] != []


@pytest.mark.parametrize(
    ("context_indexes", "reading_direction"),
    [([1], "strip"), ([0, 0], "strip"), ([0, 1, 2], "strip"), ([0], "ltr")],
)
def test_context_slices_must_be_the_ends_of_a_strip(
    client: TestClient,
    auth_headers: dict[str, str],
    context_indexes: list[int],
    reading_direction: str,
) -> None:
    options = {
        **OPTIONS,
        "reading_direction": reading_direction,
        "context_indexes": context_indexes,
    }

    response = translate(client, auth_headers, [png_bytes()] * 3, options)

    assert (response.status_code, error_code(response)) == (422, "invalid-request")


class HeldPipeline(CountingPipeline):
    """Holds every translation until the test releases it."""

    def __init__(self) -> None:
        super().__init__()
        self.translating = threading.Event()
        self.release = threading.Event()

    def translate_text(
        self, work: tuple[Image.Image, ...], options: PipelineOptions
    ) -> tuple[Image.Image, ...]:
        self.translating.set()
        assert self.release.wait(timeout=WAIT_SECONDS)
        return super().translate_text(work, options)


def wait_for(condition: Callable[[], bool]) -> bool:
    deadline = time.monotonic() + WAIT_SECONDS
    while not condition() and time.monotonic() < deadline:
        time.sleep(0.01)
    return condition()


def test_one_request_is_read_while_another_is_translated(auth_headers: dict[str, str]) -> None:
    pipeline = HeldPipeline()
    with (
        make_client(ServerSettings(token=TEST_TOKEN), pipeline) as client,
        ThreadPoolExecutor(max_workers=2) as executor,
    ):
        first = executor.submit(translate, client, auth_headers, [png_bytes(color=(1, 1, 1))])
        assert pipeline.translating.wait(timeout=WAIT_SECONDS)
        second = executor.submit(translate, client, auth_headers, [png_bytes(color=(2, 2, 2))])

        # The second page is read while the model still holds the first.
        read_meanwhile = wait_for(lambda: pipeline.calls == 2)
        pipeline.release.set()

        assert [first.result().status_code, second.result().status_code] == [200, 200]
    assert read_meanwhile


def test_identical_requests_at_the_same_time_share_the_work(
    auth_headers: dict[str, str],
) -> None:
    pipeline = HeldPipeline()
    with (
        make_client(ServerSettings(token=TEST_TOKEN), pipeline) as client,
        ThreadPoolExecutor(max_workers=2) as executor,
    ):
        first = executor.submit(translate, client, auth_headers, [png_bytes()])
        assert pipeline.translating.wait(timeout=WAIT_SECONDS)
        second = executor.submit(translate, client, auth_headers, [png_bytes()])
        # Without sharing, the second request would be read now (the OCR is free).
        time.sleep(0.3)
        pipeline.release.set()

        assert first.result().json() == second.result().json()
    assert pipeline.calls == 1


def test_repeated_requests_come_from_the_cache(
    client: TestClient, auth_headers: dict[str, str], pipeline: CountingPipeline
) -> None:
    image = png_bytes()

    first = translate(client, auth_headers, [image])
    # Priority only orders the work, so it must not cause a new translation.
    second = translate(client, auth_headers, [image], {**OPTIONS, "priority": "prefetch"})
    translate(client, auth_headers, [image], {**OPTIONS, "target_lang": "es"})

    assert first.json() == second.json()
    assert pipeline.calls == 2


def test_lookup_returns_only_images_already_translated(
    client: TestClient, auth_headers: dict[str, str]
) -> None:
    image = png_bytes()
    lookup_body = {"image_sha256s": [hashlib.sha256(image).hexdigest()], "options": OPTIONS}

    before = client.post("/v1/lookup", headers=auth_headers, json=lookup_body)
    translated = translate(client, auth_headers, [image])
    after = client.post("/v1/lookup", headers=auth_headers, json=lookup_body)

    assert before.status_code == 404
    assert error_code(before) == "not-cached"
    assert after.status_code == 200
    assert after.json() == translated.json()


def test_lookup_rejects_malformed_hashes(client: TestClient, auth_headers: dict[str, str]) -> None:
    response = client.post(
        "/v1/lookup", headers=auth_headers, json={"image_sha256s": ["../etc"], "options": OPTIONS}
    )

    assert response.status_code == 422
    assert error_code(response) == "invalid-request"


def test_invalid_options_are_rejected(client: TestClient, auth_headers: dict[str, str]) -> None:
    not_json = translate(client, auth_headers, [png_bytes()], "not json")
    unknown_language = translate(
        client, auth_headers, [png_bytes()], {**OPTIONS, "source_lang": "xx"}
    )
    extra_field = translate(client, auth_headers, [png_bytes()], {**OPTIONS, "debug": True})

    for response in (not_json, unknown_language, extra_field):
        assert response.status_code == 422
        assert error_code(response) == "invalid-request"


def test_files_that_are_not_images_are_rejected(
    client: TestClient, auth_headers: dict[str, str]
) -> None:
    response = translate(client, auth_headers, [b"<html>not an image</html>"])

    assert response.status_code == 422
    assert error_code(response) == "invalid-image"


def test_size_limits_are_enforced(auth_headers: dict[str, str]) -> None:
    small_files = make_client(
        ServerSettings(token=TEST_TOKEN, max_image_bytes=100), CountingPipeline()
    )
    few_pixels = make_client(
        ServerSettings(token=TEST_TOKEN, max_image_pixels=1000), CountingPipeline()
    )
    one_image = make_client(
        ServerSettings(token=TEST_TOKEN, max_images_per_request=1), CountingPipeline()
    )

    too_big = translate(small_files, auth_headers, [png_bytes()])
    too_many_pixels = translate(few_pixels, auth_headers, [png_bytes()])
    too_many_images = translate(one_image, auth_headers, [png_bytes(), png_bytes()])

    assert (too_big.status_code, error_code(too_big)) == (413, "image-too-large")
    assert (too_many_pixels.status_code, error_code(too_many_pixels)) == (413, "image-too-large")
    assert (too_many_images.status_code, error_code(too_many_images)) == (413, "too-many-images")


def test_unknown_routes_use_the_error_format(client: TestClient) -> None:
    response = client.get("/nothing-here")

    assert response.status_code == 404
    assert error_code(response) == "not-found"


class FailingPipeline(CountingPipeline):
    def read(
        self, images: Sequence[Image.Image], options: PipelineOptions
    ) -> tuple[Image.Image, ...]:
        raise RuntimeError("secret internal detail")


def test_unexpected_errors_hide_the_details(auth_headers: dict[str, str]) -> None:
    client = make_client(
        ServerSettings(token=TEST_TOKEN), FailingPipeline(), raise_server_exceptions=False
    )

    response = translate(client, auth_headers, [png_bytes()])

    assert response.status_code == 500
    assert error_code(response) == "internal-error"
    assert "secret" not in response.text


class UnavailableTranslatorPipeline(CountingPipeline):
    def translate_text(
        self, work: tuple[Image.Image, ...], options: PipelineOptions
    ) -> tuple[Image.Image, ...]:
        raise TranslatorError("O Ollama não está rodando em http://127.0.0.1:11434.")


def test_an_unavailable_translator_is_a_503_with_the_reason(auth_headers: dict[str, str]) -> None:
    client = make_client(ServerSettings(token=TEST_TOKEN), UnavailableTranslatorPipeline())

    response = translate(client, auth_headers, [png_bytes()])

    assert response.status_code == 503
    assert response.json()["error"] == {
        "code": "translator-unavailable",
        "message": "O Ollama não está rodando em http://127.0.0.1:11434.",
    }


TEXT_REQUEST = {"source_lang": "auto", "target_lang": "pt-BR"}


def test_page_texts_keep_their_markers_and_order(
    client: TestClient, auth_headers: dict[str, str]
) -> None:
    texts = ["Click <0>here</0> to continue.", "Chapter one<0/>The end"]

    response = client.post(
        "/v1/translate-text", headers=auth_headers, json={**TEXT_REQUEST, "texts": texts}
    )

    assert response.status_code == 200
    body = response.json()
    # The demo pipeline writes the texts in capitals.
    assert body["translations"] == ["CLICK <0>HERE</0> TO CONTINUE.", "CHAPTER ONE<0/>THE END"]
    assert body["text_version"] == "demo-text-1"


def test_page_texts_are_remembered_one_by_one(
    client: TestClient, auth_headers: dict[str, str], pipeline: CountingPipeline
) -> None:
    def send(texts: list[str]) -> list[str]:
        response = client.post(
            "/v1/translate-text", headers=auth_headers, json={**TEXT_REQUEST, "texts": texts}
        )
        return response.json()["translations"]

    send(["Hello", "World"])
    answer = send(["World", "Again", "Again"])

    assert answer == ["WORLD", "AGAIN", "AGAIN"]
    # Only the new text went to the translator, once.
    assert pipeline.text_calls == [["Hello", "World"], ["Again"]]


@pytest.mark.parametrize(
    "body",
    [
        {**TEXT_REQUEST, "texts": []},
        {**TEXT_REQUEST, "texts": [""]},
        {**TEXT_REQUEST, "texts": ["Hi"], "source_lang": "English"},
        {**TEXT_REQUEST, "texts": ["Hi"], "target_lang": "xx"},
    ],
)
def test_invalid_page_text_requests_are_rejected(
    client: TestClient, auth_headers: dict[str, str], body: dict[str, Any]
) -> None:
    response = client.post("/v1/translate-text", headers=auth_headers, json=body)

    assert response.status_code == 422


class UnavailableTextPipeline(CountingPipeline):
    def translate_texts(
        self, texts: Sequence[str], source_language: str, target_language: str
    ) -> list[str]:
        raise TranslatorError("O Ollama não está rodando em http://127.0.0.1:11434.")


def test_page_texts_report_an_unavailable_translator(auth_headers: dict[str, str]) -> None:
    client = make_client(ServerSettings(token=TEST_TOKEN), UnavailableTextPipeline())

    response = client.post(
        "/v1/translate-text", headers=auth_headers, json={**TEXT_REQUEST, "texts": ["Hi"]}
    )

    assert (response.status_code, error_code(response)) == (503, "translator-unavailable")
