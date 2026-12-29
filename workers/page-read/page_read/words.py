"""The words of a page, from the table of the engine."""

from typing import NamedTuple

from answer import Refusal
from box import Box

WORDS = 20_000
WORD_CHARS = 200
# The rows of words, among those of pages, blocks, paragraphs and lines.
WORD_LEVEL = "5"


class Word(NamedTuple):
    text: str
    box: Box
    confidence: float
    line: tuple[int, int, int]


def words_in(table):
    words = []
    for row in table.splitlines():
        level, _, block, paragraph, line, _, left, top, width, height, conf, text = row.split(
            "\t", 11
        )
        text = text.strip()
        if level != WORD_LEVEL or not text:
            continue
        if len(words) == WORDS:
            raise Refusal("over_words")
        left, top = int(left), int(top)
        words.append(
            Word(
                text[:WORD_CHARS],
                Box(left, top, left + int(width), top + int(height)),
                # A word that the engine could not score has less than none.
                round(max(0, float(conf)) / 100, 3),
                (int(block), int(paragraph), int(line)),
            )
        )
    return words
