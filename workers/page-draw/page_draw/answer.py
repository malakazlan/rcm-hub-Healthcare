"""What the child may answer: the words are those of the contract of the child."""

import json
import os

PAGES = 2_000
MEGAPIXELS = 100
DRAW_MEGAPIXELS = 200
DPI = 200
LAYER_WORDS = 20_000
LAYER_BYTES = 2 * 1024 * 1024
LAYER_CHARS = 200

LIMIT_OF_REASON = {
    "over_pages": "pages",
    "over_megapixels": "megapixels",
    "over_draw_limit": "drawMegapixels",
}


class Refusal(Exception):
    """The file is not drawn. It holds a word of the contract and no word of the file."""

    def __init__(self, reason, page=None):
        super().__init__(reason)
        self.reason = reason
        self.page = page

    def answer(self):
        answer = {"version": 1, "outcome": "refused", "reason": self.reason}
        if self.reason in LIMIT_OF_REASON:
            answer["limit"] = LIMIT_OF_REASON[self.reason]
        if self.page is not None:
            answer["page"] = self.page
        return answer


def checked_size(width, height, page):
    """The size of a drawn page, tested before anything of that size is made."""
    if width < 1 or height < 1:
        raise Refusal("broken", page)
    if width * height > MEGAPIXELS * 1_000_000:
        raise Refusal("over_megapixels", page)
    return width, height


def write(output, answer):
    """Written last and under its name at once, so that a child that is ended has no answer."""
    path = os.path.join(output, "answer.json")
    with open(path + ".tmp", "x", encoding="ascii") as file:
        json.dump(answer, file, separators=(",", ":"))
    os.rename(path + ".tmp", path)
