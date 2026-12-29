"""
Where a page shows a card or a cheque, and nothing of what it says there. The lengths are in
points at 200 dots an inch.
"""

import re
from itertools import groupby, pairwise

from box import Box, at_most, bounds

PROPOSALS = 8

# What may stand between the digits of a number: hyphens and dashes, dots, slashes and spaces.
BETWEEN = r"\- ./\u2010-\u2015\u2212"
PART_OF_NUMBER = re.compile(rf"[0-9{BETWEEN}]+")
CARD_DIGITS = range(13, 20)
BANK_NUMBER = re.compile(rf"(?:[0-9][{BETWEEN}]*){{9}}")

# The glyphs of a bank line: 0.117 inch high, and 8 of them an inch.
LEAST_HEIGHT, MOST_HEIGHT = 20, 26
LEAST_PITCH, MOST_PITCH = 23, 27
OFF_LINE = 3
GLYPHS = 20
EVEN_GAPS = 18


def proposals(picture, words, pieces):
    found = {"card": cards(picture, words), "cheque": cheques(picture, words, pieces)}
    # A page has one cheque at most, so that the areas that are put together are of cards.
    room = PROPOSALS - len(found["cheque"])
    return [
        {"kind": kind, "area": area.answer()}
        for kind, areas in found.items()
        for area in (at_most(areas, room) if kind == "card" else areas)
    ]


def cards(picture, words):
    return [
        area(picture, line[first:last])
        for line in (list(line) for _, line in groupby(words, lambda word: word.line))
        for first, last in numbers_of_cards(line)
    ]


def numbers_of_cards(line):
    """The first word and the end of each number of a card. Two that share a word are one."""
    found = []
    for first in range(len(line)):
        last = end_of_card(line, first)
        if last is None:
            continue
        if found and first < found[-1][1]:
            found[-1] = (found[-1][0], max(last, found[-1][1]))
        else:
            found.append((first, last))
    return found


def end_of_card(line, first):
    """Where the longest number of a card that begins with this word ends."""
    digits, end = "", None
    for at in range(first, len(line)):
        text = line[at].text
        more = "".join(re.findall("[0-9]", text))
        if not PART_OF_NUMBER.fullmatch(text) or not digits + more:
            break
        digits += more
        if len(digits) >= CARD_DIGITS.stop:
            break
        if more and len(digits) in CARD_DIGITS and passes_luhn(digits):
            end = at + 1
    return end


def passes_luhn(digits):
    doubled = (sum(divmod(2 * int(digit), 10)) for digit in digits[-2::-2])
    return (sum(map(int, digits[-1::-2])) + sum(doubled)) % 10 == 0


def area(picture, words):
    """The words with the height of one of them on every side, as far as the picture goes."""
    box = bounds([word.box for word in words])
    around = max(word.box.bottom - word.box.top for word in words)
    return Box(
        max(0, box.left - around),
        max(0, box.top - around),
        min(picture.width, box.right + around),
        min(picture.height, box.bottom + around),
    )


def cheques(picture, words, pieces):
    """From the uppermost sign of a bank line in the bottom quarter to the end of the page."""
    quarter = picture.height * 3 // 4
    tops = [
        word.box.top
        for word in words
        if word.box.top >= quarter and BANK_NUMBER.search(word.text)
    ]
    for row in rows_of_glyphs(picture, [piece for piece in pieces if piece.top >= quarter]):
        tops.append(max(0, row.top - (row.bottom - row.top)))
    return [Box(0, min(tops), picture.width, picture.height)] if tops else []


def rows_of_glyphs(picture, pieces):
    least, most = picture.scaled(LEAST_HEIGHT), picture.scaled(MOST_HEIGHT)
    glyphs = sorted((p for p in pieces if least <= p.bottom - p.top <= most), key=middle)
    first = end = 0
    # Once for each line on which the uppermost glyph of a row can stand.
    for upper, _ in groupby(glyphs, key=middle):
        while middle(glyphs[first]) < upper:
            first += 1
        while end < len(glyphs) and middle(glyphs[end]) <= upper + 2 * picture.scaled(OFF_LINE):
            end += 1
        if is_even(picture, glyphs[first:end]):
            yield bounds(glyphs[first:end])


def middle(piece):
    return (piece.top + piece.bottom) / 2


def is_even(picture, row):
    lefts = sorted(piece.left for piece in row)
    least, most = picture.scaled(LEAST_PITCH), picture.scaled(MOST_PITCH)
    even = sum(least <= right - left <= most for left, right in pairwise(lefts))
    return len(row) >= GLYPHS and even >= EVEN_GAPS
