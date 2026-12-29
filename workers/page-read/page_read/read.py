"""The words of the picture, or that it shows a cheque or a card and nothing else."""

import json
import os

from answer import Refusal
from detect import proposals
from engine import words_of
from not_read import MARK_HEIGHT, not_read
from picture import one_bit
from pieces import pieces
from words import words_in

WORDS_BYTES = 2_097_152


def read(picture, detect, output):
    table = words_of(picture)
    if table is None:
        raise Refusal("engine_failed")
    words = words_in(table)
    ink = one_bit(picture)
    found = list(pieces(ink, picture.width, picture.height, picture.scaled(MARK_HEIGHT)))
    proposed = proposals(picture, words, found) if detect else []
    if proposed:
        return {"version": 1, "outcome": "proposed", "proposals": proposed}
    unread = not_read(picture, words, found)
    if words or unread:
        write_words(output, words, unread)
    return {
        "version": 1,
        "outcome": "read",
        "words": len(words),
        "meanConfidence": mean_confidence(words),
        "inkShare": round(ink.count(1) / len(ink), 6),
    }


def mean_confidence(words):
    """The mean of the confidences, that of a long word for more than that of a short one."""
    if not words:
        return None
    letters = sum(len(word.text) for word in words)
    return round(sum(word.confidence * len(word.text) for word in words) / letters, 3)


def write_words(output, words, areas):
    found = {
        "version": 1,
        "words": [
            {
                "number": number,
                "text": word.text,
                "box": word.box.answer(),
                "confidence": word.confidence,
                "line": dict(zip(("block", "paragraph", "line"), word.line)),
            }
            for number, word in enumerate(words, 1)
        ],
        "notRead": [area.answer() for area in areas],
    }
    text = json.dumps(found, ensure_ascii=False, separators=(",", ":")).encode()
    if len(text) > WORDS_BYTES:
        raise Refusal("over_words")
    with open(os.path.join(output, "words.json"), "xb") as file:
        file.write(text)
