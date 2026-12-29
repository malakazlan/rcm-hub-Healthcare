"""The quarter turn, clockwise, that makes the picture upright."""

from engine import orientation_of


def orient(picture):
    found = orientation_of(picture)
    if found is None:
        return {"version": 1, "outcome": "unoriented", "reason": "too_few_characters"}
    return {
        "version": 1,
        "outcome": "oriented",
        # The engine tells how far the picture is turned, clockwise: the rest of the circle
        # brings it back.
        "turn": -found["orient_deg"] % 360,
        "confidence": round(found["orient_conf"], 3),
    }
