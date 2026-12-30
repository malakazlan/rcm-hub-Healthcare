"""python -I -S -B page_draw <input directory> <output directory>"""

import os

# First of all: from here on no error can carry a byte of the file to a stream.
null = os.open(os.devnull, os.O_WRONLY)
os.dup2(null, 1)
os.dup2(null, 2)
os.close(null)

import json
import sys

# Started with -S, Python runs no code of its environment at the start and does not look for
# it: the two packages are found here. Both that look and `ctypes`, which asks for a home,
# would ask the machine for the name of the user, and the jail ends a child for the call.
sys.path.append(os.path.join(sys.prefix, "lib", "python3.14", "site-packages"))
os.environ["HOME"] = "/"

# Of this child and of how it draws: another number is another drawing of the same page.
CODE_VERSION = 1

# What the runner takes for the end of a child that had no more room: the signal of `abort` as
# a code. The first process of a jail cannot send itself the signal.
NO_MEMORY = 128 + 6

MODES = ("survey", "draw", "layer")
SIGNATURES = {
    "pdf": (b"%PDF",),
    "png": (b"\x89PNG\r\n\x1a\n",),
    "jpeg": (b"\xff\xd8\xff",),
    "tiff": (b"II*\0", b"MM\0*"),
}


def main(source, output):
    try:
        with open(os.path.join(source, "request.json"), "rb") as file:
            mode, kind, pages = read_request(json.load(file))
    except (ValueError, KeyError, TypeError):
        return 2
    write(output, answer_to(mode, kind, pages, os.path.join(source, "file"), output))
    return 0


def read_request(request):
    mode, kind = request["mode"], request["kind"]
    if request["version"] != 1 or mode not in MODES or kind not in SIGNATURES:
        raise ValueError
    pages = request["pages"] if mode != "survey" else []
    return mode, kind, [(page["number"], page["turn"], page["tilt"]) for page in pages]


def answer_to(mode, kind, pages, path, output):
    with open(path, "rb") as file:
        # An image has no text beside its points.
        if not file.read(8).startswith(SIGNATURES[kind]) or (mode == "layer" and kind != "pdf"):
            return Refusal("kind_mismatch").answer()
    # The libraries are loaded only now that the kind is known.
    import PIL
    from pypdfium2.version import PDFIUM_INFO

    from draw import draw
    from image import ImageFile
    from layer import layer
    from pdf import PdfFile
    from survey import survey

    try:
        file = PdfFile(path) if kind == "pdf" else ImageFile(path, kind)
        if mode == "survey":
            answer = survey(file, kind)
        else:
            answer = (draw if mode == "draw" else layer)(file, pages, output)
    except Refusal as refusal:
        return refusal.answer()
    versions = f"pd{CODE_VERSION}-pdfium{PDFIUM_INFO.build}-pil{PIL.__version__}"
    return {**answer, "drawingVersion": versions}


try:
    from answer import Refusal, write

    code = main(*sys.argv[1:])
except MemoryError:
    code = NO_MEMORY
sys.exit(code)
