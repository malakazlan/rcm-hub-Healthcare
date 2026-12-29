"""The pages of an image: one, or the frames of a TIFF. Each is drawn at its own size."""

import warnings
from contextlib import contextmanager

# The three readers that are used, by name: no other one of the library is loaded.
from PIL import Image, JpegImagePlugin, PngImagePlugin, TiffImagePlugin

from answer import MEGAPIXELS, PAGES, Refusal, checked_size

FORMATS = {
    "png": PngImagePlugin.PngImageFile.format,
    "jpeg": JpegImagePlugin.JpegImageFile.format,
    "tiff": TiffImagePlugin.TiffImageFile.format,
}
WHITE = (255, 255, 255)
# Clockwise. What the library names a turn of 90 is counter-clockwise.
TURNS = {
    90: Image.Transpose.ROTATE_270,
    180: Image.Transpose.ROTATE_180,
    270: Image.Transpose.ROTATE_90,
}

# Past the limit the library only warns, and refuses at twice the limit: here both refuse.
Image.MAX_IMAGE_PIXELS = MEGAPIXELS * 1_000_000
warnings.simplefilter("error", Image.DecompressionBombWarning)


@contextmanager
def reading(page):
    """Whatever the library says of a damaged image is one word."""
    try:
        yield
    except (Refusal, MemoryError):
        raise
    except (Image.DecompressionBombWarning, Image.DecompressionBombError):
        raise Refusal("over_megapixels", page) from None
    except Exception:
        raise Refusal("broken", page) from None


class ImageFile:
    def __init__(self, path, kind):
        self.is_tiff = kind == "tiff"
        with reading(1):
            formats = (FORMATS[kind],)
            if kind == "png":
                # The sums of its parts, which a drawing would pass over.
                Image.open(path, formats=formats).verify()
            self.image = Image.open(path, formats=formats)

    def count(self):
        """How many frames there are, without a point of them read."""
        count = 1
        while self.is_tiff:
            with reading(count + 1):
                try:
                    self.image.seek(count)
                except EOFError:
                    break
            count += 1
            if count > PAGES:
                raise Refusal("over_pages")
        return count

    def size(self, number):
        with reading(number):
            if self.is_tiff:
                self.image.seek(number - 1)
            if self.image.mode in ("I", "F"):
                # Numbers without a brightness that is white.
                raise Refusal("broken", number)
            return checked_size(*self.image.size, number)

    def points(self, number, turn, tilt):
        self.size(number)
        with reading(number):
            image = on_paper(self.image)
            if turn != 0:
                image = image.transpose(TURNS[turn])
            return (*image.size, tilted(image, tilt).tobytes())


def on_paper(image):
    """In colour, and on white where the image covers nothing."""
    if image.mode.startswith("I;16"):
        # The library takes the lowest eight bits of sixteen; the highest are the brightness.
        image = image.convert("I").point(lambda value: value / 257).convert("L")
    if image.has_transparency_data:
        image = image.convert("RGBA")
        paper = Image.new("RGB", image.size, WHITE)
        paper.paste(image, mask=image)
        return paper
    return image.convert("RGB")


def tilted(image, tilt):
    if tilt == 0:
        return image
    return image.rotate(tilt, resample=Image.Resampling.BICUBIC, expand=False, fillcolor=WHITE)
