"""Texts of web pages: links and formatting travel as numbered markers.

The extension turns the inline tags of a block into `<n>…</n>` (an element with
text) and `<n/>` (an element without text, such as a line break), and puts the
original elements back where the markers land in the translation. A
translation must therefore keep every marker, well nested; the order may change,
because languages order words differently.
"""

import re
from collections import Counter
from collections.abc import Sequence

from kmoverlay_server.pipeline.translators import TranslationRequest, Translator, TranslatorError

MARKER = re.compile(r"<(/?)(\d+)(/?)>")
# The same pattern as one group, so `split` keeps the markers between the pieces.
MARKER_SPLIT = re.compile(r"(</?\d+/?>)")
WRONG_COUNT_MESSAGE = "O tradutor devolveu um número de traduções diferente do número de textos."


def translate_keeping_markers(
    translator: Translator, texts: Sequence[str], request: TranslationRequest
) -> list[str]:
    """Translates the texts; each translation keeps the markers of its text.

    A translation that loses or breaks markers is asked again; when it fails
    again, the pieces between the markers are translated one by one, which keeps
    the formatting at the cost of some fluency.

    Raises:
        TranslatorError: when the translator fails or loses texts.
    """
    translations = _translate(translator, texts, request)
    broken = _broken(texts, translations)
    if broken:
        retried = _translate(translator, [texts[index] for index in broken], request)
        for index, translation in zip(broken, retried, strict=True):
            translations[index] = translation
        broken = _broken(texts, translations)
    if broken:
        pieced = _translate_pieces(translator, [texts[index] for index in broken], request)
        for index, translation in zip(broken, pieced, strict=True):
            translations[index] = translation
    return translations


def keeps_markers(source: str, translation: str) -> bool:
    """True when the translation has exactly the markers of the source, well nested."""
    return Counter(_markers(source)) == Counter(_markers(translation)) and is_well_formed(
        translation
    )


def is_well_formed(text: str) -> bool:
    """Every `<n>` is closed by its `</n>` without crossing another pair; `<n/>` stands alone."""
    open_numbers: list[str] = []
    for match in MARKER.finditer(text):
        closing, number, alone = match.groups()
        if closing and alone:
            return False
        if alone:
            continue
        if not closing:
            open_numbers.append(number)
        elif not open_numbers or open_numbers.pop() != number:
            return False
    return not open_numbers


def _translate(
    translator: Translator, texts: Sequence[str], request: TranslationRequest
) -> list[str]:
    if not texts:
        return []
    translations = translator.translate(texts, request)
    if len(translations) != len(texts):
        raise TranslatorError(WRONG_COUNT_MESSAGE)
    return list(translations)


def _broken(texts: Sequence[str], translations: Sequence[str]) -> list[int]:
    return [
        index
        for index, (text, translation) in enumerate(zip(texts, translations, strict=True))
        if not keeps_markers(text, translation)
    ]


def _translate_pieces(
    translator: Translator, texts: Sequence[str], request: TranslationRequest
) -> list[str]:
    """Translates the words between the markers (all in one call) and puts the markers back."""
    splits = [MARKER_SPLIT.split(text) for text in texts]
    # `split` alternates words (even positions) and markers (odd positions).
    pieces = [part.strip() for parts in splits for part in parts[::2] if _has_letters(part)]
    translated = iter(_translate(translator, pieces, request))
    results = []
    for parts in splits:
        rebuilt = []
        for position, part in enumerate(parts):
            if position % 2 == 0 and _has_letters(part):
                leading = part[: len(part) - len(part.lstrip())]
                trailing = part[len(part.rstrip()) :]
                rebuilt.append(f"{leading}{next(translated)}{trailing}")
            else:
                rebuilt.append(part)
        results.append("".join(rebuilt))
    return results


def _markers(text: str) -> list[str]:
    return [match.group(0) for match in MARKER.finditer(text)]


def _has_letters(text: str) -> bool:
    return any(character.isalpha() for character in text)
