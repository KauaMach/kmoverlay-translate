"""Translation with a local LLM served by Ollama (https://ollama.com)."""

import json
import logging
from collections.abc import Sequence
from dataclasses import replace
from typing import Any

import httpx

from kmoverlay_server.pipeline.translators import TranslationRequest, TranslatorError, language_name

DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434"
DEFAULT_OLLAMA_MODEL = "gemma3:4b"
# Ollama unloads an idle model after 5 minutes by default; reading pauses are often longer.
DEFAULT_KEEP_ALIVE = "30m"
# The first call also loads the model into memory, which can take a while.
REQUEST_TIMEOUT_SECONDS = 180.0
# Low temperature: the same balloon should get the same translation.
TEMPERATURE = 0.2
# Raised whenever the prompt or the examples change (see docs/benchmark-fase-0.md).
PROMPT_VERSION = 3
# The same for the prompt of web page texts.
WEB_PROMPT_VERSION = 1
HTTP_NOT_FOUND = 404
# Long pages are split: small models drift on long answers, and each call returns sooner.
MAX_SEGMENTS_PER_CALL = 16

SYSTEM_PROMPT = """You are a professional comic book translator. Translate the speech balloons
of one comic page from {source} to {target}.
- Translate every segment, keeping their number and order; never merge or split segments.
- The segments come from the same page, in reading order: use them as context for each other
  (who is talking, the scene, the mood).
- The text comes from OCR in capital letters: ignore the capitalization and write in normal
  sentence case.
- Write the way people really talk in {target} comics: natural, informal and short,
  never stiff and never word for word.
- Translate idioms, slang and expressions by their meaning, with a natural equivalent.
- Keep names. Keep the punctuation "...", "!", "?" and "?!".
- Translate sound effects and actions between asterisks too (e.g. *SIGH*).{style}
- The earlier messages are only examples: never repeat their text.
- Answer only with JSON that maps each segment number to its translation:
  {{"1": "...", "2": "..."}}."""

# Extra rules for targets where small models drift to another variety of the language.
TARGET_STYLE = {
    "pt-BR": (
        '\n- Use Brazilian Portuguese as people speak it: "você", "a gente", "tá", "tô", "pra";'
        '\n  never European Portuguese forms such as "protege-me", "estás" or "autocarro".'
    ),
}

# Worked examples per target (not taken from the benchmark samples), sent as earlier chat turns.
FEW_SHOT_EXAMPLES = {
    "pt-BR": [
        (
            ["WATCH OUT!", "IT'S RAINING CATS AND DOGS OUT THERE.", "I'LL BE RIGHT BACK."],
            ["Cuidado!", "Tá chovendo canivete lá fora.", "Já volto."],
        ),
        (
            ["COME ON, HURRY UP!", "WHAT ARE YOU UP TO NOW?", "*YAWN* GIVE ME FIVE MINUTES..."],
            [
                "Anda, vai logo!",
                "O que você tá aprontando agora?",
                "*bocejo* Me dá cinco minutos...",
            ],
        ),
    ],
}

WEB_SYSTEM_PROMPT = """You are a professional translator. Translate the texts of one web page
from {source} to {target}.
- Translate every segment, keeping their number and order; never merge or split segments.
- The segments come from the same page, in reading order: use them as context for each other.
- Keep the meaning, the tone and the register of the original, in natural {target};
  never word for word.
- Markers such as <0>, </0> and <1/> stand for links and formatting: keep each marker of a
  segment exactly once, around the words that match the marked ones. Never translate, add or
  drop markers.
- Keep names, numbers, URLs, code and e-mail addresses as they are.{style}
- The earlier messages are only examples: never repeat their text.
- Answer only with JSON that maps each segment number to its translation:
  {{"1": "...", "2": "..."}}."""

WEB_TARGET_STYLE = {
    "pt-BR": (
        "\n- Use Brazilian Portuguese; never European Portuguese forms such as"
        ' "estás" or "autocarro".'
    ),
}

WEB_FEW_SHOT_EXAMPLES = {
    "pt-BR": [
        (
            [
                "Click <0>here</0> to continue.",
                "Posted by <0>admin</0> on <1>May 5</1>",
                "Chapter 12<0/>The <1>storm</1> begins",
            ],
            [
                "Clique <0>aqui</0> para continuar.",
                "Publicado por <0>admin</0> em <1>5 de maio</1>",
                "Capítulo 12<0/>Começa a <1>tempestade</1>",
            ],
        ),
    ],
}

logger = logging.getLogger(__name__)


class OllamaTranslator:
    """Translates a page in a few chat calls, falling back to one call per balloon.

    Answers are keyed by segment number: with a plain list, small models sometimes
    start by repeating the examples, shifting every translation to the wrong balloon.
    """

    def __init__(
        self,
        base_url: str = DEFAULT_OLLAMA_URL,
        model: str = DEFAULT_OLLAMA_MODEL,
        keep_alive: str = DEFAULT_KEEP_ALIVE,
        client: httpx.Client | None = None,
    ) -> None:
        self.name = f"ollama:{model}"
        self.version = f"{self.name}:prompt-{PROMPT_VERSION}"
        self.web_version = f"{self.name}:web-prompt-{WEB_PROMPT_VERSION}"
        self._base_url = base_url
        self._model = model
        self._keep_alive = keep_alive
        self._client = client or httpx.Client(base_url=base_url, timeout=REQUEST_TIMEOUT_SECONDS)

    def translate(self, segments: Sequence[str], request: TranslationRequest) -> list[str]:
        """Translates the page; a balloon the model keeps failing on stays in the original."""
        translations: list[str] = []
        context = request.context
        for start in range(0, len(segments), MAX_SEGMENTS_PER_CALL):
            chunk = segments[start : start + MAX_SEGMENTS_PER_CALL]
            translations.extend(self._translate_chunk(chunk, replace(request, context=context)))
            # The lines just translated give context to the next part of the page.
            context = tuple(chunk)
        return translations

    def warm_up(self) -> None:
        """Loads the model into memory now, so the first page does not wait for it.

        Raises:
            TranslatorError: when Ollama is not running or the model is not installed.
        """
        # A generate call without a prompt only loads the model.
        self._post("/api/generate", {"model": self._model, "keep_alive": self._keep_alive})

    def unload(self) -> None:
        """Asks Ollama to free the model now (`keep_alive: 0`), not after the keep-alive time."""
        try:
            response = self._client.post(
                "/api/generate", json={"model": self._model, "keep_alive": 0}
            )
            response.raise_for_status()
        except httpx.HTTPError as error:
            # Not fatal: Ollama frees the model by itself after the keep-alive time anyway.
            logger.warning("Could not unload the Ollama model %s: %s", self._model, error)

    def _translate_chunk(self, segments: Sequence[str], request: TranslationRequest) -> list[str]:
        page = self._chat(segments, request)
        if page is not None:
            return page
        # Texts are not logged: they come from the pages the user reads.
        logger.warning(
            "Ollama answered badly for %d segments; translating one by one", len(segments)
        )
        translations = []
        for segment in segments:
            single = self._chat([segment], request)
            translations.append(single[0] if single is not None else segment)
        return translations

    def _chat(self, segments: Sequence[str], request: TranslationRequest) -> list[str] | None:
        """One chat call; `None` when the answer does not have one translation per segment."""
        payload = {
            "model": self._model,
            "stream": False,
            # Thinking models would spend minutes reasoning before each answer.
            "think": False,
            "keep_alive": self._keep_alive,
            "format": translations_schema(len(segments)),
            "options": {"temperature": TEMPERATURE},
            "messages": build_messages(segments, request),
        }
        response = self._post("/api/chat", payload)
        return parse_translations(response.json(), len(segments))

    def _post(self, path: str, payload: dict[str, Any]) -> httpx.Response:
        """Calls Ollama, turning every failure into a `TranslatorError` the reader understands."""
        try:
            response = self._client.post(path, json=payload)
        except httpx.ConnectError as error:
            raise TranslatorError(f"O Ollama não está rodando em {self._base_url}.") from error
        except httpx.TimeoutException as error:
            raise TranslatorError("O Ollama demorou demais para responder.") from error
        if response.status_code == HTTP_NOT_FOUND:
            raise TranslatorError(
                f"O modelo {self._model} não está instalado no Ollama; "
                f"rode: ollama pull {self._model}"
            )
        if response.is_error:
            raise TranslatorError(f"O Ollama respondeu com erro (HTTP {response.status_code}).")
        return response


def translations_schema(count: int) -> dict[str, Any]:
    """JSON schema Ollama uses to constrain the answer: one string per segment number."""
    keys = segment_keys(count)
    return {
        "type": "object",
        "properties": {key: {"type": "string"} for key in keys},
        "required": keys,
        "additionalProperties": False,
    }


def segment_keys(count: int) -> list[str]:
    """Segment numbers as JSON keys, starting at 1 as people count."""
    return [str(number) for number in range(1, count + 1)]


def parse_translations(body: Any, expected: int) -> list[str] | None:
    """Translations from an Ollama chat answer, in segment order.

    Returns `None` when the answer is malformed or misses a segment.
    """
    message = body.get("message") if isinstance(body, dict) else None
    content = message.get("content") if isinstance(message, dict) else None
    if not isinstance(content, str):
        return None
    try:
        parsed = json.loads(content)
    except json.JSONDecodeError:
        return None
    if not isinstance(parsed, dict):
        return None
    translations = [parsed.get(key) for key in segment_keys(expected)]
    if not all(isinstance(item, str) for item in translations):
        return None
    return [item.strip() for item in translations if isinstance(item, str)]


def build_messages(segments: Sequence[str], request: TranslationRequest) -> list[dict[str, str]]:
    """System prompt, worked examples for the target language, then the page to translate."""
    web = request.kind == "web"
    prompt = WEB_SYSTEM_PROMPT if web else SYSTEM_PROMPT
    styles = WEB_TARGET_STYLE if web else TARGET_STYLE
    examples = WEB_FEW_SHOT_EXAMPLES if web else FEW_SHOT_EXAMPLES
    system = prompt.format(
        source=language_name(request.source_language),
        target=language_name(request.target_language),
        style=styles.get(request.target_language, ""),
    )
    messages = [{"role": "system", "content": system}]
    for example_segments, example_translations in examples.get(request.target_language, []):
        messages.append(
            {"role": "user", "content": _as_json({"segments": _numbered(example_segments)})}
        )
        messages.append({"role": "assistant", "content": _as_json(_numbered(example_translations))})
    messages.append({"role": "user", "content": _as_json(_user_content(segments, request))})
    return messages


def _numbered(texts: Sequence[str]) -> dict[str, str]:
    return dict(zip(segment_keys(len(texts)), texts, strict=True))


def _as_json(value: dict[str, Any]) -> str:
    return json.dumps(value, ensure_ascii=False)


def _user_content(segments: Sequence[str], request: TranslationRequest) -> dict[str, Any]:
    content: dict[str, Any] = {"segments": _numbered(segments)}
    if request.context:
        content["previous_page"] = list(request.context)
    return content
