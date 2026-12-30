"""
The words that a PDF has for its pages beside what is drawn: what it says, not what it shows.

Each word stands where its signs are drawn, in points of the picture. The library tells of a
sign in the space of the page as it was written: without the turn that the file gives the page
(`/Rotate`), with the part of it that is shown (`/CropBox`) anywhere in it, and from the bottom
up. So the place of the upper left, the upper right and the lower left corner of the picture is
asked of the library (`FPDF_DeviceToPage`), for the same size and the same quarter turns that
the page is drawn with, and a sign is placed between those three. A tilt then moves the corners
of its box as `tilted` moves the points of the picture.

Three calls are not those of the wrapper of the library but of the library itself:
`FPDFText_GetUnicode`, one a sign and with the first signs of a plane past the first as two
halves, `FPDFText_IsHyphen` for a hyphen at the end of a line, which the library gives another
number, and `FPDFText_GetMatrix`, without which the size of the type is only the number that
the file writes before the font and not the size it is drawn at.

What makes a word is ours, for the library knows only signs. A white sign, a jump to another
line, and a gap wider than half of the mean sign each end one; gaps are measured between the
boxes that the signs have of their line, since a comma or a full stop has a shape far from
those beside it and an amount would come apart. A sign whose font draws nothing, as in a scan
that was recognised, has no other box than that of its line. A word of more signs than a page
may tell of in one becomes two. A word that lies beside the page is told as one point at the
nearest edge: it is there, and nothing of it is seen.
"""

import ctypes
import json
import math
import os
import unicodedata

import pypdfium2.raw as pdfium

from answer import DPI, LAYER_BYTES, LAYER_CHARS, LAYER_WORDS
from draw import check_pages, folder_of_pages
from pdf import reading


def layer(file, pages, output):
    check_pages(file, pages)
    folder = folder_of_pages(output)
    return {
        "version": 1,
        "outcome": "layered",
        "pages": [layer_page(file, folder, *page) for page in pages],
    }


def layer_page(file, folder, number, turn, tilt):
    size = file.size(number)
    if turn in (90, 270):
        size = size[::-1]
    page = file.page(number)
    with reading(number):
        words = words_of(page, size, placing(page, size, turn, tilt))
    if words is not None:
        text = json.dumps({"version": 1, "words": words}, separators=(",", ":"))
        if len(text) <= LAYER_BYTES:
            with open(os.path.join(folder, f"{number:04}.layer.json"), "x", encoding="ascii") as f:
                f.write(text)
            return {"number": number, "words": len(words), "bytes": len(text)}
    return {"number": number, "outcome": "over_limit"}


def placing(page, size, turn, tilt):
    """Gives the function from a box of the page to its left, top, right and bottom."""
    width, height = size

    def on_page(x, y):
        found = ctypes.c_double(), ctypes.c_double()
        pdfium.FPDF_DeviceToPage(page, 0, 0, width, height, turn // 90, x, y, *found)
        return found[0].value, found[1].value

    left, top = on_page(0, 0)

    def along(corner, points):
        """How far a point of the page goes along one side of the picture, for x and for y."""
        x, y = corner[0] - left, corner[1] - top
        square = x * x + y * y
        return points * x / square, points * y / square

    across, down = along(on_page(width, 0), width), along(on_page(0, height), height)
    cos, sin = math.cos(math.radians(tilt)), math.sin(math.radians(tilt))

    def corner(x, y):
        x, y = x - left, y - top
        # From the middle of the picture, about which it is tilted.
        x, y = (
            x * across[0] + y * across[1] - width / 2,
            x * down[0] + y * down[1] - height / 2,
        )
        return x * cos + y * sin + width / 2, y * cos - x * sin + height / 2

    def place(box):
        left, bottom, right, top = box
        corners = corner(left, top), corner(right, top), corner(left, bottom), corner(right, bottom)
        xs, ys = zip(*corners)
        return min(xs), min(ys), max(xs), max(ys)

    return place


class Word:
    """The signs that stand together, as they come."""

    def __init__(self, font_size):
        self.text = ""
        self.font_size = font_size
        # Around what is seen of the signs, and what each has of its line, from which their
        # distances are taken: the shape of a full stop is far from those beside it.
        self.boxes = []
        self.last = None
        self.width = 0

    def goes_on(self, line):
        """Whether a sign there is of this word: no wide gap and no other line is between."""
        last = self.last
        gap = max(line[0] - last[2], last[0] - line[2], line[1] - last[3], last[1] - line[3])
        return gap <= self.width / len(self.boxes) / 2

    def add(self, sign, box, line):
        self.text += sign
        self.boxes.append(box)
        self.last = line
        self.width += line[2] - line[0]

    def told(self, width, height):
        # Two halves of one sign become it, and a half without its other goes.
        text = self.text.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "ignore")
        lefts, tops, rights, bottoms = zip(*self.boxes)
        # Rounded to hold every point that the word touches, and kept in the picture: a word
        # beside the page stands at its edge.
        left = min(max(math.floor(min(lefts)), 0), width - 1)
        top = min(max(math.floor(min(tops)), 0), height - 1)
        box = {
            "left": left,
            "top": top,
            "width": max(min(math.ceil(max(rights)), width) - left, 1),
            "height": max(min(math.ceil(max(bottoms)), height) - top, 1),
        }
        return {"text": text, "box": box, "fontSize": self.font_size}


def words_of(page, size, place):
    """The words of a page, or None when there are more of them, or of their signs, than are told of."""
    text = page.get_textpage()
    words = []
    word = None
    signs = 0
    for index in range(text.count_chars()):
        sign = sign_of(text, index)
        if sign.isspace():
            word = None
            continue
        if unicodedata.category(sign) == "Cc":
            # A font that does not say what its shapes mean.
            continue
        signs += 1
        if signs > LAYER_BYTES:
            # Each takes one byte of the file at least.
            return None
        line = place(text.get_charbox(index, loose=True))
        box = text.get_charbox(index)
        # A sign without a shape has a box without a height: it is where its line has it.
        box = place(box) if box[3] - box[1] > 0.1 and box[2] - box[0] > 0.1 else line
        if word is None or len(word.text) == LAYER_CHARS or not word.goes_on(line):
            if len(words) == LAYER_WORDS:
                return None
            word = Word(font_size(text, index))
            words.append(word)
        word.add(sign, box, line)
    told = (word.told(*size) for word in words)
    return [word for word in told if word["text"]]


def sign_of(text, index):
    if pdfium.FPDFText_IsHyphen(text, index) == 1:
        return "-"
    return chr(pdfium.FPDFText_GetUnicode(text, index))


def font_size(text, index):
    """As it is drawn, in points of 1/72 inch."""
    matrix = pdfium.FS_MATRIX()
    if not pdfium.FPDFText_GetMatrix(text, index, matrix):
        return None
    size = abs(pdfium.FPDFText_GetFontSize(text, index)) * math.hypot(matrix.c, matrix.d)
    return round(size, 2) if math.isfinite(size) else None
