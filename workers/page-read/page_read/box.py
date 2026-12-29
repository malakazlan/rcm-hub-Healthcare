"""Rectangles of points of the picture. `right` and `bottom` are the first points outside."""

from typing import NamedTuple


class Box(NamedTuple):
    left: int
    top: int
    right: int
    bottom: int

    def meets(self, other):
        """Whether the two share a point."""
        return (
            self.left < other.right
            and other.left < self.right
            and self.top < other.bottom
            and other.top < self.bottom
        )

    def touches(self, other):
        """Whether the two share a point or lie side by side."""
        return (
            self.left <= other.right
            and other.left <= self.right
            and self.top <= other.bottom
            and other.top <= self.bottom
        )

    def answer(self):
        width, height = self.right - self.left, self.bottom - self.top
        return {"left": self.left, "top": self.top, "width": width, "height": height}


def bounds(boxes):
    """The smallest box that holds them all."""
    lefts, tops, rights, bottoms = zip(*boxes)
    return Box(min(lefts), min(tops), max(rights), max(bottoms))


def at_most(boxes, most):
    """The boxes, the last of them as their bounds where they are more."""
    return boxes if len(boxes) <= most else [*boxes[: most - 1], bounds(boxes[most - 1 :])]
