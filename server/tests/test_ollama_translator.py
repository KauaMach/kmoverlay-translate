import json
from collections.abc import Callable
from typing import Any

import httpx
import pytest

from kmoverlay_server.pipeline.translators import TranslationRequest, TranslatorError
from kmoverlay_server.pipeline.translators.ollama import (
    DEFAULT_KEEP_ALIVE,
    MAX_SEGMENTS_PER_CALL,
    PROMPT_VERSION,
    OllamaTranslator,
    build_messages,
    parse_translations,
    translations_schema,
)

REQUEST = TranslationRequest("en", "pt-BR")
MODEL = "gemma3:4b"


def numbered(texts: list[str]) -> dict[str, str]:
    return {str(number): text for number, text in enumerate(texts, start=1)}


def chat_answer(translations: list[str] | str) -> httpx.Response:
    content = translations if isinstance(translations, str) else json.dumps(numbered(translations))
    return httpx.Response(
        200, json={"message": {"role": "assistant", "content": content}, "done": True}
    )


def translator_with(
    handler: Callable[[httpx.Request], httpx.Response],
) -> tuple[OllamaTranslator, list[Any]]:
    sent: list[Any] = []

    def record(request: httpx.Request) -> httpx.Response:
        sent.append((request.url.path, json.loads(request.content)))
        return handler(request)

    client = httpx.Client(base_url="http://ollama.test", transport=httpx.MockTransport(record))
    return OllamaTranslator(base_url="http://ollama.test", model=MODEL, client=client), sent


def test_translates_the_whole_page_in_one_call() -> None:
    translator, sent = translator_with(
        lambda _request: chat_answer(["Você chegou atrasado!", "O trem atrasou!"])
    )

    result = translator.translate(["YOU ARE LATE!", "THE TRAIN WAS DELAYED!"], REQUEST)

    assert result == ["Você chegou atrasado!", "O trem atrasou!"]
    [(path, payload)] = sent
    assert path == "/api/chat"
    assert payload["model"] == MODEL
    assert payload["stream"] is False
    assert payload["keep_alive"] == DEFAULT_KEEP_ALIVE
    assert payload["think"] is False
    assert payload["format"] == translations_schema(2)
    assert "English" in payload["messages"][0]["content"]
    assert "Brazilian Portuguese" in payload["messages"][0]["content"]
    assert json.loads(payload["messages"][-1]["content"]) == {
        "segments": {"1": "YOU ARE LATE!", "2": "THE TRAIN WAS DELAYED!"}
    }


def test_the_answer_is_keyed_by_segment_number() -> None:
    schema = translations_schema(2)

    assert schema["required"] == ["1", "2"]
    assert schema["additionalProperties"] is False
    # Keys answered out of order still land on the right balloon.
    translator, _ = translator_with(
        lambda _request: chat_answer(json.dumps({"2": "segunda", "1": "primeira"}))
    )
    assert translator.translate(["FIRST", "SECOND"], REQUEST) == ["primeira", "segunda"]


def test_long_pages_are_split_and_each_part_sees_the_previous_lines() -> None:
    segments = [f"LINE {number}" for number in range(MAX_SEGMENTS_PER_CALL + 2)]

    def answer(request: httpx.Request) -> httpx.Response:
        asked = json.loads(json.loads(request.content)["messages"][-1]["content"])["segments"]
        return chat_answer([text.lower() for text in asked.values()])

    translator, sent = translator_with(answer)

    result = translator.translate(segments, REQUEST)

    assert result == [segment.lower() for segment in segments]
    assert len(sent) == 2
    second = json.loads(sent[1][1]["messages"][-1]["content"])
    assert second["previous_page"] == segments[:MAX_SEGMENTS_PER_CALL]
    assert list(second["segments"].values()) == segments[MAX_SEGMENTS_PER_CALL:]


def test_falls_back_to_one_balloon_at_a_time_when_a_segment_is_missing() -> None:
    answers = iter([chat_answer(["só uma"]), chat_answer(["primeira"]), chat_answer("not json")])
    translator, sent = translator_with(lambda _request: next(answers))

    result = translator.translate(["FIRST", "SECOND"], REQUEST)

    # The second balloon keeps failing, so it stays in the original instead of losing the page.
    assert result == ["primeira", "SECOND"]
    assert len(sent) == 3


def test_explains_when_ollama_is_not_running() -> None:
    def refuse(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("connection refused", request=request)

    translator, _ = translator_with(refuse)

    with pytest.raises(TranslatorError, match="não está rodando"):
        translator.translate(["HELLO"], REQUEST)


def test_explains_how_to_install_a_missing_model() -> None:
    translator, _ = translator_with(
        lambda _request: httpx.Response(404, json={"error": "model not found"})
    )

    with pytest.raises(TranslatorError, match=f"ollama pull {MODEL}"):
        translator.translate(["HELLO"], REQUEST)


def test_other_http_errors_are_reported() -> None:
    translator, _ = translator_with(lambda _request: httpx.Response(500, json={"error": "boom"}))

    with pytest.raises(TranslatorError, match="HTTP 500"):
        translator.translate(["HELLO"], REQUEST)


def test_previous_page_lines_go_as_context() -> None:
    translator, sent = translator_with(lambda _request: chat_answer(["Oi"]))

    translator.translate(["HI"], TranslationRequest("en", "pt-BR", context=("EARLIER LINE",)))

    assert json.loads(sent[0][1]["messages"][-1]["content"])["previous_page"] == ["EARLIER LINE"]


def test_nothing_to_translate_makes_no_call() -> None:
    translator, sent = translator_with(lambda _request: chat_answer([]))

    assert translator.translate([], REQUEST) == []
    assert sent == []


def test_unload_frees_the_model() -> None:
    translator, sent = translator_with(lambda _request: httpx.Response(200, json={"done": True}))

    translator.unload()

    assert sent == [("/api/generate", {"model": MODEL, "keep_alive": 0})]


def test_parsing_rejects_malformed_answers() -> None:
    assert parse_translations({"message": {"content": '{"1": " Oi "}'}}, 1) == ["Oi"]
    assert parse_translations({"message": {"content": '{"1": 1}'}}, 1) is None
    assert parse_translations({"message": {"content": '{"1": "a"}'}}, 2) is None
    assert parse_translations({"message": {"content": '["a"]'}}, 1) is None
    assert parse_translations({"message": {"content": "{}"}}, 1) is None
    assert parse_translations({"error": "x"}, 1) is None


def test_warm_up_loads_the_model_without_a_prompt() -> None:
    translator, sent = translator_with(lambda _request: httpx.Response(200, json={"done": True}))

    translator.warm_up()

    assert sent == [("/api/generate", {"model": MODEL, "keep_alive": DEFAULT_KEEP_ALIVE})]


def test_warm_up_reports_a_missing_model() -> None:
    translator, _ = translator_with(
        lambda _request: httpx.Response(404, json={"error": "not found"})
    )

    with pytest.raises(TranslatorError, match="ollama pull"):
        translator.warm_up()


def test_keep_alive_can_be_changed() -> None:
    sent: list[Any] = []

    def record(request: httpx.Request) -> httpx.Response:
        sent.append(json.loads(request.content))
        return httpx.Response(200, json={"done": True})

    client = httpx.Client(base_url="http://ollama.test", transport=httpx.MockTransport(record))
    OllamaTranslator(model=MODEL, keep_alive="2h", client=client).warm_up()

    assert sent[0]["keep_alive"] == "2h"


def test_brazilian_portuguese_gets_style_rules_and_worked_examples() -> None:
    messages = build_messages(["HI"], REQUEST)

    assert '"tá"' in messages[0]["content"]
    assert [message["role"] for message in messages[1:]] == ["user", "assistant"] * 2 + ["user"]
    for user, assistant in zip(messages[1:-1:2], messages[2:-1:2], strict=True):
        examples = json.loads(user["content"])["segments"]
        assert list(json.loads(assistant["content"])) == list(examples)


def test_other_targets_get_no_brazilian_rules() -> None:
    messages = build_messages(["HI"], TranslationRequest("en", "es"))

    assert '"tá"' not in messages[0]["content"]
    assert "Spanish" in messages[0]["content"]
    assert len(messages) == 2


def test_the_version_changes_with_the_model_and_the_prompt() -> None:
    translator = OllamaTranslator(model=MODEL)

    assert translator.name == f"ollama:{MODEL}"
    assert translator.version == f"ollama:{MODEL}:prompt-{PROMPT_VERSION}"


def test_web_texts_use_their_own_prompt_and_examples() -> None:
    request = TranslationRequest("auto", "pt-BR", kind="web")

    messages = build_messages(["Click <0>here</0>"], request)

    assert "web page" in messages[0]["content"]
    assert "the language each segment is written in" in messages[0]["content"]
    assert "<0>aqui</0>" in messages[2]["content"]
    assert OllamaTranslator(model=MODEL).web_version == f"ollama:{MODEL}:web-prompt-1"
