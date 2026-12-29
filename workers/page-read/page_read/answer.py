"""What the child may answer: the words are those of the contract of the child."""

import json
import os

MEGAPIXELS = 100


class Refusal(Exception):
    """The picture is not read. It holds a word of the contract and no word of the page."""

    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason

    def answer(self):
        return {"version": 1, "outcome": "refused", "reason": self.reason}


def write(output, answer):
    """Written last and under its name at once, so that a child that is ended has no answer."""
    path = os.path.join(output, "answer.json")
    with open(path + ".tmp", "x", encoding="ascii") as file:
        json.dump(answer, file, separators=(",", ":"), allow_nan=False)
    os.rename(path + ".tmp", path)
