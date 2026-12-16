"""Request and response bodies of the API contract."""

from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints

SourceLanguage = Literal["en", "ja", "ko", "zh", "es", "ru"]
TargetLanguage = Literal["pt-BR", "en", "es"]
SHA256_PATTERN = r"^[0-9a-f]{64}$"
MAX_SERIES_ID_LENGTH = 200
# A language code such as "fr" or "zh-TW", or "auto" when the texts may mix languages.
TEXT_LANGUAGE_PATTERN = r"^(auto|[a-z]{2,3}(-[A-Za-z0-9]{2,8})*)$"
MAX_TEXTS_PER_REQUEST = 64
MAX_TEXT_LENGTH = 5000

Sha256 = Annotated[str, StringConstraints(pattern=SHA256_PATTERN)]
"""Lowercase hexadecimal SHA-256 digest of the original image bytes."""

Output = Literal["image", "patches", "regions"]
"""`image`: the whole translated picture; `patches`: only the parts that changed;
`regions`: only the text, nothing drawn."""


class TranslateOptions(BaseModel):
    """Options of `POST /v1/translate` and `POST /v1/lookup`."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    source_lang: SourceLanguage
    target_lang: TargetLanguage
    reading_direction: Literal["ltr", "rtl", "strip"] = "ltr"
    output: Output = "image"
    # Only orders the work; it never changes the result, so it is left out of cache keys.
    priority: Literal["visible", "prefetch"] = "visible"
    series_id: str | None = Field(default=None, max_length=MAX_SERIES_ID_LENGTH)
    context_indexes: tuple[int, ...] = ()
    """Strip slices sent only so balloons cut at the edge are read whole: the
    first and/or the last image. Only the part next to the others is read, and
    their results come back empty."""

    def cache_fields(self) -> dict[str, Any]:
        """Options that change the result, for the cache key."""
        return self.model_dump(exclude={"priority"})


class Region(BaseModel):
    """A translated text area; the polygon uses pixels of the original image."""

    polygon: list[tuple[int, int]]
    source_text: str
    translated_text: str


class Patch(BaseModel):
    """A translated part of an image, drawn over the original at (`x`, `y`)."""

    x: int
    y: int
    width: int
    height: int
    image_webp_base64: str


class ImageResult(BaseModel):
    """Result for one image, in the order the images were sent."""

    image_sha256: str
    width: int
    height: int
    """Size of the original image: the unit of the polygons and patches."""
    image_webp_base64: str | None = None
    regions: list[Region]
    patches: list[Patch] = Field(default_factory=list)


class TranslateResponse(BaseModel):
    """Body of `POST /v1/translate` and `POST /v1/lookup`."""

    pipeline_version: str
    results: list[ImageResult]
    timings_ms: dict[str, int]


class LookupRequest(BaseModel):
    """Body of `POST /v1/lookup`: the hashes of images already translated once."""

    model_config = ConfigDict(extra="forbid")

    image_sha256s: list[Sha256] = Field(min_length=1)
    options: TranslateOptions


PageText = Annotated[str, StringConstraints(min_length=1, max_length=MAX_TEXT_LENGTH)]


class TranslateTextRequest(BaseModel):
    """Body of `POST /v1/translate-text`: texts of a web page, in reading order.

    Links and formatting inside a text are numbered markers (`<0>…</0>`, `<1/>`)
    that come back in the translation.
    """

    model_config = ConfigDict(extra="forbid")

    texts: list[PageText] = Field(min_length=1, max_length=MAX_TEXTS_PER_REQUEST)
    source_lang: Annotated[str, StringConstraints(pattern=TEXT_LANGUAGE_PATTERN)]
    target_lang: TargetLanguage
    priority: Literal["visible", "prefetch"] = "visible"


class TranslateTextResponse(BaseModel):
    """Body of `POST /v1/translate-text`: one translation per text, in the same order."""

    text_version: str
    """A client cache entry with another version is stale."""
    translations: list[str]
    timings_ms: dict[str, int]


class HealthResponse(BaseModel):
    """Body of `GET /v1/health`."""

    status: Literal["ok"]
    gpu_name: str | None
    models_loaded: bool
    translator: str
    pipeline_version: str
    """Same as in the translations: a client cache entry with another version is stale."""
