"""The real pipeline: read the text, translate it, erase the original and write the translation."""

import itertools
from collections.abc import Sequence
from dataclasses import dataclass, replace

from PIL import Image

from kmoverlay_server.pipeline.inpainter import erase_text, erased_area
from kmoverlay_server.pipeline.ocr_readers import TextReader
from kmoverlay_server.pipeline.page_pipeline import PageResult, PipelineOptions, TranslatedRegion
from kmoverlay_server.pipeline.text_blocks import (
    Box,
    TextBlock,
    group_lines,
    is_story_text,
    union_box,
)
from kmoverlay_server.pipeline.text_renderer import render_translations
from kmoverlay_server.pipeline.translators import TranslationRequest, Translator, TranslatorError
from kmoverlay_server.pipeline.web_text import translate_keeping_markers
from kmoverlay_server.result_cache import MemoryResultCache

PIPELINE_VERSION = "ocr-2"
# Raised when the handling of page texts (the markers) changes.
WEB_TEXT_VERSION = "web-1"
WRONG_COUNT_MESSAGE = "O tradutor devolveu um número de traduções diferente do número de balões."
# Balloons remembered for consistency; a chapter has a few hundred.
SEGMENT_MEMORY_SIZE = 2000


@dataclass(frozen=True)
class PageWork:
    """A request between the stages of the pipeline."""

    pages: tuple[Image.Image, ...]
    """The images as they are processed: each one alone, or strip slices joined in one."""
    slice_heights: tuple[int, ...] | None
    """Heights of the joined slices, to cut the results back; `None` when nothing was joined."""
    blocks: tuple[tuple[TextBlock, ...], ...]
    """The balloons of each processed page, in reading order."""
    translations: tuple[tuple[str, ...], ...] = ()
    """One translation per balloon, filled by `translate_text`."""


class TranslationPipeline:
    """Reads, translates, erases and renders; implements `PagePipeline[PageWork]`."""

    gpu_name: str | None = None
    models_loaded = True

    def __init__(self, reader: TextReader, translator: Translator) -> None:
        self._reader = reader
        self._translator = translator
        self._remembered = MemoryResultCache[str](SEGMENT_MEMORY_SIZE)

    @property
    def translator_name(self) -> str:
        return self._translator.name

    @property
    def version(self) -> str:
        """Changes when the reader or the translator changes, so caches never mix them."""
        return f"{PIPELINE_VERSION}+{self._reader.name}+{self._translator.version}"

    @property
    def text_version(self) -> str:
        return f"{WEB_TEXT_VERSION}+{self._translator.web_version}"

    def translate_texts(
        self, texts: Sequence[str], source_language: str, target_language: str
    ) -> list[str]:
        """Translates texts of a web page, keeping their formatting markers.

        Raises:
            TranslatorError: when the translator fails or loses texts.
        """
        request = TranslationRequest(source_language, target_language, kind="web")
        return translate_keeping_markers(self._translator, texts, request)

    def read(self, images: Sequence[Image.Image], options: PipelineOptions) -> PageWork:
        """Finds the balloons; consecutive strip slices are joined so no balloon is cut."""
        if options.reading_direction == "strip" and len(images) > 1 and _same_width(images):
            pages: tuple[Image.Image, ...] = (_stack(images),)
            heights: tuple[int, ...] | None = tuple(image.height for image in images)
        else:
            pages = tuple(images)
            heights = None
        blocks = tuple(tuple(self._story_blocks(page, options)) for page in pages)
        return PageWork(pages=pages, slice_heights=heights, blocks=blocks)

    def translate_text(self, work: PageWork, options: PipelineOptions) -> PageWork:
        """Translates every balloon of the request in one go, so the translator sees it all.

        Raises:
            TranslatorError: when the translator fails or loses balloons.
        """
        segments = [block.text for page_blocks in work.blocks for block in page_blocks]
        remaining = iter(self._translate(segments, options))
        translations = tuple(
            tuple(itertools.islice(remaining, len(page_blocks))) for page_blocks in work.blocks
        )
        return replace(work, translations=translations)

    def render(self, work: PageWork, options: PipelineOptions) -> list[PageResult]:
        """Erases the original text and writes the translations; joined slices are cut back."""
        results = [
            _page_result(page, list(blocks), list(translations), options.render_image)
            for page, blocks, translations in zip(
                work.pages, work.blocks, work.translations, strict=True
            )
        ]
        if work.slice_heights is None:
            return results
        [joined] = results
        return _split(joined, work.slice_heights)

    def warm_up(self) -> None:
        """Loads the OCR and the translation model.

        Raises:
            TranslatorError: when the translator is unreachable.
        """
        self._reader.warm_up()
        self._translator.warm_up()

    def _story_blocks(self, image: Image.Image, options: PipelineOptions) -> list[TextBlock]:
        blocks = group_lines(self._reader.read(image), options.reading_direction)
        return [block for block in blocks if is_story_text(block.text, options.source_language)]

    def _translate(self, segments: list[str], options: PipelineOptions) -> list[str]:
        if not segments:
            return []
        translations = self._translator.translate(
            segments, TranslationRequest(options.source_language, options.target_language)
        )
        if len(translations) != len(segments):
            raise TranslatorError(WRONG_COUNT_MESSAGE)
        return self._keep_consistent(segments, translations, options)

    def _keep_consistent(
        self, segments: list[str], translations: list[str], options: PipelineOptions
    ) -> list[str]:
        """Reuses the first translation of a balloon seen before.

        A balloon cut between two strip requests is sent in both (as context in
        one of them); reusing the first translation makes its two halves match.
        Repeated lines also keep the same translation across the chapter.
        """
        prefix = f"{self._translator.version}|{options.source_language}|{options.target_language}|"
        consistent = []
        for segment, translation in zip(segments, translations, strict=True):
            key = prefix + segment
            remembered = self._remembered.get(key)
            if remembered is None:
                self._remembered.put(key, translation)
                consistent.append(translation)
            else:
                consistent.append(remembered)
        return consistent


def _page_result(
    image: Image.Image, blocks: list[TextBlock], translations: list[str], render_image: bool
) -> PageResult:
    regions = tuple(
        TranslatedRegion(
            polygon=_polygon(block.box), source_text=block.text, translated_text=translation
        )
        for block, translation in zip(blocks, translations, strict=True)
    )
    if not render_image:
        return PageResult(image=None, regions=regions)
    erased, colors = erase_text(image, blocks)
    rendered = render_translations(erased, blocks, colors, translations)
    changed_areas = tuple(
        union_box([erased_area(block, image.size), inked])
        for block, inked in zip(blocks, rendered.inked_boxes, strict=True)
    )
    return PageResult(image=rendered.image, regions=regions, changed_areas=changed_areas)


def _polygon(box: Box) -> tuple[tuple[int, int], ...]:
    left, top, right, bottom = box
    return ((left, top), (right, top), (right, bottom), (left, bottom))


def _same_width(images: Sequence[Image.Image]) -> bool:
    return len({image.width for image in images}) == 1


def _stack(images: Sequence[Image.Image]) -> Image.Image:
    joined = Image.new("RGB", (images[0].width, sum(image.height for image in images)))
    top = 0
    for image in images:
        joined.paste(image.convert("RGB"), (0, top))
        top += image.height
    return joined


def _split(result: PageResult, heights: Sequence[int]) -> list[PageResult]:
    """Cuts a joined result back into slices.

    A region belongs to the slice of its center; a changed area is shared by
    every slice it crosses, so a balloon cut between two slices changes both.
    """
    pieces = []
    top = 0
    for height in heights:
        bottom = top + height
        regions = tuple(
            TranslatedRegion(
                polygon=tuple((x, y - top) for x, y in region.polygon),
                source_text=region.source_text,
                translated_text=region.translated_text,
            )
            for region in result.regions
            if top <= _center_y(region) < bottom
        )
        image = (
            None
            if result.image is None
            else result.image.crop((0, top, result.image.width, bottom))
        )
        changed_areas = tuple(
            (left, max(area_top, top) - top, right, min(area_bottom, bottom) - top)
            for left, area_top, right, area_bottom in result.changed_areas
            if area_top < bottom and area_bottom > top
        )
        pieces.append(PageResult(image=image, regions=regions, changed_areas=changed_areas))
        top = bottom
    return pieces


def _center_y(region: TranslatedRegion) -> float:
    ys = [y for _, y in region.polygon]
    return (min(ys) + max(ys)) / 2
