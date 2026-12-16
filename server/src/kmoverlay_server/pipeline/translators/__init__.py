"""Translators: every engine (Ollama, NLLB…) translates a list of segments the same way."""

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Literal, Protocol

LANGUAGE_NAMES = {
    "auto": "the language each segment is written in",
    "en": "English",
    "ja": "Japanese",
    "ko": "Korean",
    "zh": "Chinese",
    "zh-CN": "Simplified Chinese",
    "zh-TW": "Traditional Chinese",
    "es": "Spanish",
    "ru": "Russian",
    "pt": "Portuguese",
    "pt-BR": "Brazilian Portuguese",
    "fr": "French",
    "de": "German",
    "it": "Italian",
    "id": "Indonesian",
    "vi": "Vietnamese",
    "th": "Thai",
    "tr": "Turkish",
    "ar": "Arabic",
    "pl": "Polish",
    "uk": "Ukrainian",
}

TextKind = Literal["comic", "web"]
"""Comic balloons (speech, read by the OCR) or texts of a web page (with formatting markers)."""


class TranslatorError(RuntimeError):
    """The translator could not answer; the message is shown to the reader (Portuguese)."""


@dataclass(frozen=True)
class TranslationRequest:
    """Languages of a request and, optionally, earlier lines that give context."""

    source_language: str
    target_language: str
    context: tuple[str, ...] = ()
    kind: TextKind = "comic"


class Translator(Protocol):
    """Translates segments (balloons) in one call, keeping their number and order."""

    name: str
    """Shown to the user, e.g. `ollama:gemma3:4b`."""

    version: str
    """Part of the pipeline version: changes with the model and the prompt, so caches
    never serve translations made by an older setup."""

    web_version: str
    """The same for web page texts, which use another prompt."""

    def translate(self, segments: Sequence[str], request: TranslationRequest) -> list[str]:
        """One translation per segment, in the same order.

        Raises:
            TranslatorError: when the engine is unreachable or keeps answering badly.
        """
        ...

    def warm_up(self) -> None:
        """Loads the model now, so the first page does not wait for it.

        Raises:
            TranslatorError: when the engine is unreachable.
        """
        ...

    def unload(self) -> None:
        """Frees the memory (VRAM) of the model; the next call loads it again."""
        ...


def language_name(code: str) -> str:
    """English name of a language code, for prompts."""
    return LANGUAGE_NAMES.get(code, code)
