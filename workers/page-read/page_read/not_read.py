"""The ink of a page that no word stands for. The lengths are in points at 200 dots an inch."""

from box import at_most, bounds

# A piece no taller or no wider than this is a mark or a rule.
MARK_HEIGHT, MARK_WIDTH = 8, 16
AREAS = 500
# So many rows of the picture are looked up together.
BAND = 64


def not_read(picture, words, pieces):
    height, width = picture.scaled(MARK_HEIGHT), picture.scaled(MARK_WIDTH)
    bands = {}
    for word in words:
        for band in bands_of(word.box):
            bands.setdefault(band, []).append(word.box)
    unread = [
        piece
        for piece in pieces
        if piece.bottom - piece.top > height
        and piece.right - piece.left > width
        and not any(piece.meets(box) for band in bands_of(piece) for box in bands.get(band, ()))
    ]
    return at_most(merged(unread), AREAS)


def bands_of(box):
    return range(box.top // BAND, (box.bottom - 1) // BAND + 1)


def merged(boxes):
    """The boxes with those that touch as one, until no two of them do."""
    before = None
    while before != len(boxes):
        before = len(boxes)
        boxes = put_together(sorted(boxes, key=lambda box: box.top))
    return sorted(boxes, key=lambda box: (box.top, box.left))


def put_together(boxes):
    done, near = [], []
    for box in boxes:
        apart = []
        for other in near:
            if other.touches(box):
                box = bounds([other, box])
            else:
                # Nothing that comes later begins above this box.
                (apart if other.bottom >= box.top else done).append(other)
        near = [*apart, box]
    return done + near
