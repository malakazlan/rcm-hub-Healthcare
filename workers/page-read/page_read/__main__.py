"""python -I -S -B page_read <input directory> <output directory>"""

import os

# First of all: from here on no error can carry a word of the page to a stream.
null = os.open(os.devnull, os.O_WRONLY)
os.dup2(null, 1)
os.dup2(null, 2)
os.close(null)

import json
import sys

# Started with -S, Python runs no code of its environment at the start and does not look for
# it: the package is found here. Both that look and `ctypes`, which asks for a home, would ask
# the machine for the name of the user, and the jail ends a child for the call.
sys.path.append(os.path.join(sys.prefix, "lib", "python3.14", "site-packages"))
os.environ["HOME"] = "/"

# What the runner takes for the end of a child that had no more room: the signal of `abort` as
# a code. The first process of a jail cannot send itself the signal.
NO_MEMORY = 128 + 6


def main(source, output):
    try:
        with open(os.path.join(source, "request.json"), "rb") as file:
            mode, detect, size = read_request(json.load(file))
    except (ValueError, KeyError, TypeError):
        return 2
    write(output, answer_to(mode, detect, size, os.path.join(source, "file"), output))
    return 0


def read_request(request):
    mode, picture = request["mode"], request["picture"]
    size = tuple(picture[name] for name in ("width", "height", "dpi"))
    if request["version"] != 1 or mode not in ("orient", "read") or picture["channels"] != 3:
        raise ValueError
    if not all(type(value) is int and value >= 1 for value in size):
        raise ValueError
    detect = mode == "read" and request["detect"]
    if type(detect) is not bool:
        raise ValueError
    return mode, detect, size


def answer_to(mode, detect, size, path, output):
    try:
        picture = Picture(path, *size)
        # The engine is loaded only now that the picture is what the request says.
        from engine import reader_version

        versions = reader_version()
        if mode == "orient":
            from orient import orient

            answer = orient(picture)
        else:
            from read import read

            answer = read(picture, detect, output)
    except Refusal as refusal:
        return refusal.answer()
    return {**answer, "readerVersion": versions}


try:
    from answer import Refusal, write
    from picture import Picture

    code = main(*sys.argv[1:])
except MemoryError:
    code = NO_MEMORY
sys.exit(code)
