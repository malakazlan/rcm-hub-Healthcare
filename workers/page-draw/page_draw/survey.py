"""Every page of a file and the size at which it would be drawn."""

from answer import PAGES, Refusal
from pdf import PdfFile


def survey(file, kind):
    count = file.count()
    if isinstance(file, PdfFile):
        real = file.real_count()
        if real > PAGES:
            raise Refusal("over_pages")
        if real != count:
            # Pages that nobody would be shown, or that are not there.
            raise Refusal("broken")
    sizes = (file.size(number) for number in range(1, count + 1))
    pages = [
        {"number": number, "width": width, "height": height}
        for number, (width, height) in enumerate(sizes, 1)
    ]
    return {"version": 1, "outcome": "surveyed", "kind": kind, "pages": pages}
