"""The points of the named pages: red, green and blue, row by row, one file a page."""

import os

from answer import DRAW_MEGAPIXELS, Refusal


def check_pages(file, pages):
    """Each page that is asked for is one of the file."""
    count = file.count()
    for number, _, _ in pages:
        if number > count:
            raise Refusal("page_missing", number)


def draw(file, pages, output):
    check_pages(file, pages)
    sizes = [file.size(number) for number, _, _ in pages]
    if sum(width * height for width, height in sizes) > DRAW_MEGAPIXELS * 1_000_000:
        raise Refusal("over_draw_limit")

    folder = folder_of_pages(output)
    return {
        "version": 1,
        "outcome": "drawn",
        "pages": [draw_page(file, folder, *page) for page in pages],
    }


def folder_of_pages(output):
    folder = os.path.join(output, "pages")
    os.makedirs(folder, exist_ok=True)
    return folder


def draw_page(file, folder, number, turn, tilt):
    width, height, points = file.points(number, turn, tilt)
    with open(os.path.join(folder, f"{number:04}.raw"), "xb") as raw:
        raw.write(points)
    return {
        "number": number,
        "width": width,
        "height": height,
        "channels": 3,
        "bytes": len(points),
    }
