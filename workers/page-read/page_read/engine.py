"""The engine, with the two models that stand beside this folder and nothing of the machine."""

import hashlib
import os

from answer import Refusal
from tesserocr import OEM, PSM, PyTessBaseAPI, tesseract_version

# Of this child and of how it reads: another number can read other words in the same picture.
CODE_VERSION = 1

# The engine counts the points of a side in 16 bits. It leaves a longer side unread, and says of
# such a picture that it has too few letters.
MOST_SIDE = 32_767

MODELS = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "models", "")


def reader_version():
    engine = tesseract_version().split()[1]
    return f"rd{CODE_VERSION}-tess{engine}-eng{digest('eng')}-osd{digest('osd')}"


def digest(model):
    with open(f"{MODELS}{model}.traineddata", "rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()[:8]


def words_of(picture):
    """The words of the picture as Tesseract tells them in its table, or None."""
    with PyTessBaseAPI(path=MODELS, lang="eng", oem=OEM.LSTM_ONLY, psm=PSM.AUTO) as api:
        show(api, picture)
        return api.GetTSVText(0) if api.Recognize() else None


def orientation_of(picture):
    """How the picture is turned, or None where it has too few letters to tell."""
    # The one model that knows orientations is of the older engine.
    with PyTessBaseAPI(path=MODELS, lang="osd", oem=OEM.TESSERACT_ONLY, psm=PSM.OSD_ONLY) as api:
        show(api, picture)
        return api.DetectOrientationScript()


def show(api, picture):
    width = picture.width
    if max(width, picture.height) > MOST_SIDE:
        raise Refusal("engine_failed")
    api.SetImageBytes(picture.points, width, picture.height, 3, width * 3)
    api.SetSourceResolution(picture.dpi)
