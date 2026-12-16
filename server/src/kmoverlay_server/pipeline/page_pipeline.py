"""Interface shared by every image pipeline (the real one and the demonstration one)."""

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any, Literal, Protocol

from PIL import Image

ReadingDirection = Literal["ltr", "rtl", "strip"]
Point = tuple[int, int]
Box = tuple[int, int, int, int]
"""Left, top, right, bottom, in pixels of the image."""


@dataclass(frozen=True)
class PipelineOptions:
    """What the pipeline needs to know about a request."""

    source_language: str
    target_language: str
    reading_direction: ReadingDirection
    render_image: bool


@dataclass(frozen=True)
class TranslatedRegion:
    """A translated text area, in pixels of the original image."""

    polygon: tuple[Point, ...]
    source_text: str
    translated_text: str


@dataclass(frozen=True)
class PageResult:
    """Result for one image; `image` is `None` when only the regions were asked for."""

    image: Image.Image | None
    regions: tuple[TranslatedRegion, ...]
    changed_areas: tuple[Box, ...] = ()
    """Where `image` differs from the original; the rest of it is untouched."""


class PagePipeline[Work](Protocol):
    """Translates the text of a sequence of images (one page, or consecutive strip slices).

    The work is split in stages that use different hardware (the OCR and the
    drawing use the processor, the translation model the graphics card), so
    the server can read one request while the model translates another.
    """

    version: str
    """Part of every cache key, so a new pipeline never serves old results."""

    gpu_name: str | None
    models_loaded: bool
    translator_name: str
    """Shown in `/v1/health`, e.g. `ollama:gemma3:4b`."""

    def read(self, images: Sequence[Image.Image], options: PipelineOptions) -> Work:
        """Finds the text of the images."""
        ...

    def translate_text(self, work: Work, options: PipelineOptions) -> Work:
        """Translates the text found by `read`.

        Raises:
            TranslatorError: when the translator is unreachable or answers wrong.
        """
        ...

    def render(self, work: Work, options: PipelineOptions) -> list[PageResult]:
        """Writes the translations; one result per image given to `read`, in the same order."""
        ...

    text_version: str
    """Part of the cache key of page texts: changes with the translator and its prompt."""

    def translate_texts(
        self, texts: Sequence[str], source_language: str, target_language: str
    ) -> list[str]:
        """Translates texts of a web page in reading order, keeping their formatting markers.

        Raises:
            TranslatorError: when the translator is unreachable or answers wrong.
        """
        ...

    def warm_up(self) -> None:
        """Loads every model now, so the first page does not wait for them."""
        ...


def translate_pages(
    pipeline: PagePipeline[Any], images: Sequence[Image.Image], options: PipelineOptions
) -> list[PageResult]:
    """Runs the stages one after the other, for callers that do not schedule them."""
    work = pipeline.read(images, options)
    return pipeline.render(pipeline.translate_text(work, options), options)
