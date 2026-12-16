from collections.abc import Callable, Sequence

import pytest

from kmoverlay_server.pipeline.translators import TranslationRequest, TranslatorError
from kmoverlay_server.pipeline.web_text import (
    is_well_formed,
    keeps_markers,
    translate_keeping_markers,
)

WEB = TranslationRequest("en", "pt-BR", kind="web")


class ScriptedTranslator:
    """Answers each call with the function of its turn, and records the calls."""

    name = "scripted"
    version = "scripted"
    web_version = "scripted"

    def __init__(self, *turns: Callable[[str], str]) -> None:
        self._turns = list(turns)
        self.calls: list[list[str]] = []

    def translate(self, segments: Sequence[str], request: TranslationRequest) -> list[str]:
        self.calls.append(list(segments))
        turn = self._turns[min(len(self.calls), len(self._turns)) - 1]
        return [turn(segment) for segment in segments]

    def warm_up(self) -> None:
        """Nothing to load."""

    def unload(self) -> None:
        """Nothing is loaded."""


def portuguese(text: str) -> str:
    words = {"Click": "Clique", "here": "aqui", "to continue.": "para continuar.", "Hi": "Oi"}
    for english, translated in words.items():
        text = text.replace(english, translated)
    return text


def drop_markers(text: str) -> str:
    return portuguese(text).replace("<0>", "").replace("</0>", "")


@pytest.mark.parametrize(
    ("text", "well_formed"),
    [
        ("a <0>b</0> c<1/>", True),
        ("<1>x <0>y</0></1>", True),
        ("<0>a <1>b</0></1>", False),
        ("<0>open", False),
        ("close</0>", False),
        ("odd</0/>", False),
    ],
)
def test_markers_must_be_well_nested(text: str, well_formed: bool) -> None:
    assert is_well_formed(text) is well_formed


def test_markers_may_change_order_but_not_count() -> None:
    assert keeps_markers("<0>red</0> <1>car</1>", "<1>carro</1> <0>vermelho</0>")
    assert not keeps_markers("<0>red</0> <1>car</1>", "<0>carro vermelho</0>")
    assert not keeps_markers("a<0/>b", "a b")


def test_good_translations_take_one_call() -> None:
    translator = ScriptedTranslator(portuguese)

    result = translate_keeping_markers(translator, ["Click <0>here</0> to continue."], WEB)

    assert result == ["Clique <0>aqui</0> para continuar."]
    assert len(translator.calls) == 1


def test_a_text_that_loses_its_markers_is_asked_again_alone() -> None:
    translator = ScriptedTranslator(drop_markers, portuguese)

    result = translate_keeping_markers(translator, ["Hi", "Click <0>here</0> to continue."], WEB)

    assert result == ["Oi", "Clique <0>aqui</0> para continuar."]
    assert translator.calls[1] == ["Click <0>here</0> to continue."]


def test_texts_that_keep_failing_are_translated_piece_by_piece() -> None:
    translator = ScriptedTranslator(drop_markers, drop_markers, portuguese)

    [result] = translate_keeping_markers(translator, ["Click <0>here</0> to continue."], WEB)

    assert result == "Clique <0>aqui</0> para continuar."
    assert translator.calls[2] == ["Click", "here", "to continue."]


def test_a_translator_that_loses_texts_is_an_error() -> None:
    class LosingTranslator(ScriptedTranslator):
        def translate(self, segments: Sequence[str], request: TranslationRequest) -> list[str]:
            return []

    with pytest.raises(TranslatorError):
        translate_keeping_markers(LosingTranslator(), ["Hi"], WEB)
