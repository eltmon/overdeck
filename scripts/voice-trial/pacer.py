"""Decides Haru's text token of each frame, so that Haru says given words (PAN-7835).

Haru picks one text token for each frame of 133 ms. PAD means "no new text", EOP means "I start to speak". The
runner asks the pacer after each frame and puts its answer in place of Haru's own pick.
"""

from __future__ import annotations

WAYS = ("burst", "own-pauses", "phrases")
QUIET_DBFS = -45.0
QUIET_FRAMES = 3
TAIL_FRAMES = 38
FRAMES_PER_WORD = 3
PADS_BEFORE_EOP = 8
WORDS_PER_PHRASE = 6


def cut_phrases(text: str) -> list[str]:
    """Cut after punctuation, else after 6 words."""
    phrases: list[str] = []
    words: list[str] = []
    for word in text.split():
        words.append(word)
        if word[-1] in ".,;:?!" or len(words) == WORDS_PER_PHRASE:
            phrases.append(" ".join(words))
            words = []
    if words:
        phrases.append(" ".join(words))
    return phrases


class Pacer:
    """``phrases``: a list of token lists. ``words``: the number of words of each, for the way ``phrases``."""

    def __init__(self, way: str, phrases: list[list[int]], pad: int, eop: int, words: list[int] | None = None):
        if way not in (*WAYS, "silent"):
            raise ValueError(f"unknown way: {way}")
        if way == "phrases" and (words is None or len(words) != len(phrases)):
            raise ValueError("the way 'phrases' needs the number of words of each phrase")
        self.way, self.pad, self.eop = way, pad, eop
        self._tokens = [token for phrase in phrases for token in phrase]
        if way == "phrases":
            self._plan = self._phrase_plan(phrases, words)
        else:
            self._plan = [eop, *self._tokens] if way == "burst" else [eop]
        self._pads = 0
        self._tail = 0
        self._quiet = 0

    def _phrase_plan(self, phrases: list[list[int]], words: list[int]) -> list[int]:
        """The token of every frame, up to the last one of the text."""
        plan: list[int] = []
        for index, (phrase, count) in enumerate(zip(phrases, words)):
            part = [self.eop, *phrase]
            if index < len(phrases) - 1:
                part += [self.pad] * (FRAMES_PER_WORD * count - len(part))
            plan += part
        return plan

    def next(self, own_token: int, loudness: float) -> int | None:
        """The token for this frame; None: keep Haru's own. ``loudness`` of this frame in dBFS."""
        if self.way == "silent":
            return self.pad
        if self._plan:
            return self._plan.pop(0)
        if self.way == "own-pauses" and self._tokens:
            return self._own_pauses(own_token)
        return self._end(loudness)

    def _own_pauses(self, own_token: int) -> int:
        if own_token not in (self.pad, self.eop):
            self._pads = 0
            return self._tokens.pop(0)
        if self._pads == PADS_BEFORE_EOP:
            self._pads = 0
            return self.eop
        self._pads += 1
        return self.pad

    def _end(self, loudness: float) -> int | None:
        """PAD until the sound has caught up with the text; without this the last words are cut off."""
        if self._quiet >= QUIET_FRAMES or self._tail >= TAIL_FRAMES:
            return None
        self._tail += 1
        self._quiet = self._quiet + 1 if loudness < QUIET_DBFS else 0
        return self.pad
