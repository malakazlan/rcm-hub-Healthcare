"""The connected pieces of ink of a picture of one bit."""

import re

from box import Box

INK = re.compile(rb"\x01+")


class Piece:
    """A piece as far as the rows were read, or a part of the one that it was `within`."""

    __slots__ = ("bottom", "left", "right", "told", "top", "within")

    def __init__(self, left, top, right):
        self.left, self.top, self.right, self.bottom = left, top, right, top + 1
        self.told = False
        self.within = None

    def whole(self):
        piece = self
        while piece.within is not None:
            # The next look from here is shorter by half.
            piece.within = piece.within.within or piece.within
            piece = piece.within
        return piece

    def reach(self, left, right, bottom):
        self.left = min(self.left, left)
        self.right = max(self.right, right)
        self.bottom = max(self.bottom, bottom)

    def take(self, other):
        self.reach(other.left, other.right, other.bottom)
        self.top = min(self.top, other.top)
        other.within = self


def pieces(ink, width, height, least):
    """
    The bounds of each piece that is taller than `least`. Points that touch by a side are of
    one piece. Only the pieces that reach the row in hand are kept.
    """
    above = []
    row = 0
    while row < height:
        if not above:
            # The next row with ink, however far down.
            found = ink.find(1, row * width)
            if found < 0:
                return
            row = found // width
        runs = joined(runs_of(ink, width, row), above, row)
        yield from ended(above, row, least)
        above = runs
        row += 1
    yield from ended(above, height, least)


def runs_of(ink, width, row):
    """Where the runs of ink of a row begin and end. A point that touches no other is left out."""
    at = row * width
    points, before, after = (
        int.from_bytes(ink[max(0, start) : max(0, start + width)], "little")
        for start in (at, at - width, at + width)
    )
    points &= points << 8 | points >> 8 | before | after
    return (run.span() for run in INK.finditer(points.to_bytes(width, "little")))


def joined(runs, above, row):
    """Each run with the piece that it touches in the row above, or with a new one."""
    found = []
    first = 0
    for left, right in runs:
        piece = None
        while first < len(above) and above[first][1] <= left:
            first += 1
        at = first
        while at < len(above) and above[at][0] < right:
            touched = above[at][2].whole()
            if piece is None:
                piece = touched
                piece.reach(left, right, row + 1)
            elif piece is not touched:
                piece.take(touched)
            at += 1
        found.append((left, right, piece or Piece(left, row, right)))
    return found


def ended(above, row, least):
    """The pieces of the row above that this row did not go on with, each once."""
    for _, _, part in above:
        piece = part.whole()
        if piece.bottom == row and not piece.told:
            piece.told = True
            if piece.bottom - piece.top > least:
                yield Box(piece.left, piece.top, piece.right, piece.bottom)
