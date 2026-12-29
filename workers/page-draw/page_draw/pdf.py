"""The pages of a PDF. The library has no engine for the scripts of a file."""

import io
import math
from contextlib import contextmanager

import pypdfium2
import pypdfium2.raw as pdfium

from answer import DPI, PAGES, Refusal, checked_size
from image import tilted

# No font of the machine is used, only those of the file and of the library: a page is the same
# picture wherever it is drawn. The library reads this for as long as it runs.
NO_FONTS = pdfium.FPDF_SYSFONTINFO(version=1)


@contextmanager
def reading(page=None):
    """Whatever the library says of a damaged file is one word."""
    try:
        yield
    except pypdfium2.PdfiumError:
        raise Refusal("broken", page) from None


class PdfFile:
    def __init__(self, path):
        pdfium.FPDF_SetSystemFontInfo(NO_FONTS)
        try:
            self.document = pypdfium2.PdfDocument(path)
        except pypdfium2.PdfiumError as error:
            is_locked = error.err_code == pdfium.FPDF_ERR_PASSWORD
            raise Refusal("password_protected" if is_locked else "broken") from None
        # Without this, what is filled into the fields of a form is not drawn.
        with reading():
            self.document.init_forms()

    def count(self):
        """The pages that can be drawn. The library takes it from what the file says of itself."""
        count = len(self.document)
        if count > PAGES:
            raise Refusal("over_pages")
        if count < 1:
            raise Refusal("broken")
        return count

    def real_count(self):
        """
        The pages that are in the file. The library counts them when a page tree does not say
        how many it has: so it reads a copy that has every object written out and in which no
        tree says it. The copy is counted and not drawn.
        """
        copy = io.BytesIO()
        # A tree without a page is no document when it does not say how many it has.
        with reading():
            self.document.save(copy)
            silent = copy.getvalue().replace(b"/Count", b"/Kount")
            with pypdfium2.PdfDocument(silent) as counted:
                return len(counted)

    def size(self, number):
        page = self.page(number)
        with reading(number):
            width, height = page.get_size()
            # In the place of a page without an area the library draws an empty one of its own.
            left, bottom, right, top = page.get_mediabox(fallback_ok=False) or (0, 0, 1, 1)
        if left == right or bottom == top or not math.isfinite(width * height):
            raise Refusal("broken", number)
        return checked_size(round(width / 72 * DPI), round(height / 72 * DPI), number)

    def page(self, number):
        with reading(number):
            return self.document[number - 1]

    def points(self, number, turn, tilt):
        width, height = self.size(number)
        if turn in (90, 270):
            width, height = height, width
        # `render` of the library would round each side up; this is the call it makes.
        bitmap = pypdfium2.PdfBitmap.new_native(
            width, height, pdfium.FPDFBitmap_BGR, rev_byteorder=True
        )
        bitmap.fill_rect((255, 255, 255, 255), 0, 0, width, height)
        flags = pdfium.FPDF_ANNOT | pdfium.FPDF_REVERSE_BYTE_ORDER
        # Its turn is in quarters, clockwise.
        drawn = (bitmap, self.page(number), 0, 0, width, height, turn // 90, flags)
        pdfium.FPDF_RenderPageBitmap(*drawn)
        if self.document.formenv:
            pdfium.FPDF_FFLDraw(self.document.formenv, *drawn)
        if tilt == 0:
            return width, height, bitmap.buffer
        return width, height, tilted(bitmap.to_pil(), tilt).tobytes()
