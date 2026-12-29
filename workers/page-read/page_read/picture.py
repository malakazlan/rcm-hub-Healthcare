"""The one picture of a run: its points, and which of them are ink."""

import os
import stat

from answer import MEGAPIXELS, Refusal

# A point is ink when a third of its red, green and blue, rounded down, is under this.
DARK = 128
# So many points at a time are told apart.
PART = 1 << 20
# Added to the sum of a point, it sets the highest of its 16 bits when the point is light.
LIFT = int.from_bytes((0x8000 - 3 * DARK).to_bytes(2, "little") * PART, "little")
INK_OF_HIGH_BYTE = bytes(high < 0x80 for high in range(256))


class Picture:
    """`points` are red, green and blue in a byte each, row by row from the top."""

    def __init__(self, path, width, height, dpi):
        if width * height > MEGAPIXELS * 1_000_000:
            raise Refusal("over_megapixels")
        found = os.lstat(path)
        if not stat.S_ISREG(found.st_mode) or found.st_size != width * height * 3:
            raise Refusal("picture_length")
        self.width = width
        self.height = height
        self.dpi = dpi
        with open(path, "rb") as file:
            self.points = file.read()

    def scaled(self, length):
        """A length that is given in points at 200 dots an inch."""
        return length * self.dpi / 200


def one_bit(picture):
    """A byte a point, 1 for ink and 0 for paper."""
    points, count = picture.points, picture.width * picture.height
    parts = (points[at : at + 3 * PART] for at in range(0, 3 * count, 3 * PART))
    return b"".join(map(ink_of, parts))


def ink_of(points):
    # The sums of all points at once, as one number with 16 bits for each of them.
    count = len(points) // 3
    total = LIFT & ((1 << 16 * count) - 1)
    lanes = bytearray(2 * count)
    for channel in range(3):
        lanes[::2] = points[channel::3]
        total += int.from_bytes(lanes, "little")
    return total.to_bytes(2 * count, "little")[1::2].translate(INK_OF_HIGH_BYTE)
