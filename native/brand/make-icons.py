#!/usr/bin/env python3
"""
native/brand/make-icons.py — every logo and icon size from the one source logo.

    python3 native/brand/make-icons.py [source.png|webp]   (needs Pillow; macOS for the .icns)

Source: native/brand/source/thinkncollab-logo.png — the TNC mark above the
"ThinkNCollab" wordmark, on a transparent background. One look everywhere:
the mark in its own colours on black, the wordmark in white. Writes into native/brand/:

    thinkncollab-logo.png         the logo: mark + white wordmark on black
    tnc-mark.png                  the mark alone on a rounded black tile (1024)
    AppIcon.icns                  macOS app icon (the same tile)
    tnc.ico                       Windows icon, 16–256 (the same tile)
    menubar.png, menubar@2x.png   macOS menu bar template, 18 / 36 px tall: one colour by
                                  design (macOS tints menu bar icons for light and dark)
    favicon-32.png, favicon-64.png, apple-touch-icon.png   the dashboard (the same tile)
    tnc-256.png                   Linux launcher icon (the same tile)
"""

import os
import subprocess
import sys
import tempfile

from PIL import Image, ImageDraw, ImageFilter

HERE = os.path.dirname(os.path.abspath(__file__))
SOURCE = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, 'source', 'thinkncollab-logo.png')
BLACK = (0, 0, 0, 255)            # the background of the logo and every icon tile


def clean(im):
    """Solid inside, no specks outside: alpha ≥ 245 → opaque, ≤ 8 → empty."""
    im = im.convert('RGBA')
    r, g, b, a = im.split()
    a = a.point(lambda v: 255 if v >= 245 else (0 if v <= 8 else v))
    return Image.merge('RGBA', (r, g, b, a))


def bands(im):
    """(top, bottom) rows of the mark and of the wordmark: the two runs of visible rows."""
    a = im.getchannel('A')
    w, h = im.size
    rows = [y for y in range(h) if a.crop((0, y, w, y + 1)).getextrema()[1] > 40]
    out = []
    for y in rows:
        if out and y - out[-1][1] <= 6:
            out[-1][1] = y
        else:
            out.append([y, y])
    if len(out) < 2:
        sys.exit('expected the mark and the wordmark as two separate rows of the logo')
    return out[0], out[-1]


def crop_rows(im, top, bottom):
    part = im.crop((0, top, im.width, bottom + 1))
    return part.crop(part.getbbox())


def whiten(im):
    r, g, b, a = im.split()
    white = Image.new('L', im.size, 255)
    return Image.merge('RGBA', (white, white, white, a))


def stack(mark, word, gap_ratio=0.22, pad_ratio=0.12, bg=BLACK):
    """The mark centred above the wordmark, even padding all round, on bg."""
    gap = int(mark.height * gap_ratio)
    w = max(mark.width, word.width)
    h = mark.height + gap + word.height
    pad = int(max(w, h) * pad_ratio)
    out = Image.new('RGBA', (w + 2 * pad, h + 2 * pad), bg)
    out.alpha_composite(mark, (pad + (w - mark.width) // 2, pad))
    out.alpha_composite(word, (pad + (w - word.width) // 2, pad + mark.height + gap))
    return out


def square(im, size, fill=0.84, bg=(0, 0, 0, 0)):
    """im scaled to fill × size on its longer side, centred on a size × size canvas."""
    scale = fill * size / max(im.size)
    small = im.resize((max(1, round(im.width * scale)), max(1, round(im.height * scale))), Image.LANCZOS)
    out = Image.new('RGBA', (size, size), bg)
    out.alpha_composite(small, ((size - small.width) // 2, (size - small.height) // 2))
    return out


def app_icon(mark, size=1024, inset=100):
    """A rounded black tile (about 80% of the canvas on macOS) with the mark on it."""
    k = size / 1024
    tile = Image.new('RGBA', (size, size), (0, 0, 0, 0))
    shape = Image.new('L', (size, size), 0)
    ImageDraw.Draw(shape).rounded_rectangle((inset, inset, size - inset, size - inset), radius=round(185 * k), fill=255)
    tile.paste(Image.new('RGBA', (size, size), BLACK), (0, 0), shape)
    # the macOS tile leaves room around the mark; edge-to-edge tiles (small icons) give it more
    inner = square(mark, size - 2 * inset, fill=0.78 if inset else 0.9)
    tile.alpha_composite(inner, (inset, inset))
    return tile


def template(mark, px):
    """Menu bar template image px tall: black with the mark's alpha (macOS colours it for
    light/dark). The mark is wide, so the image is too: a square would leave it a sliver."""
    sil = Image.merge('RGBA', (*[Image.new('L', mark.size, 0)] * 3, mark.getchannel('A')))
    # about the visual height of the system's own menu bar symbols (the mark is wide, so it reads larger)
    h = round(px * 0.6)
    small = sil.resize((round(mark.width * h / mark.height), h), Image.LANCZOS)
    out = Image.new('RGBA', (small.width + 2, px), (0, 0, 0, 0))
    out.alpha_composite(small, (1, (px - h) // 2))
    return out


def main():
    src = clean(Image.open(SOURCE))
    (mt, mb), (wt, wb) = bands(src)
    mark = crop_rows(src, mt, mb)
    word = crop_rows(src, wt, wb)

    save = lambda im, name: im.save(os.path.join(HERE, name), optimize=True)
    for old in ('thinkncollab-logo-white.png',):          # earlier variants: one logo now
        if os.path.exists(os.path.join(HERE, old)):
            os.remove(os.path.join(HERE, old))
    save(stack(mark, whiten(word)), 'thinkncollab-logo.png')
    icon = app_icon(mark)
    save(app_icon(mark, inset=0), 'tnc-mark.png')
    if sys.platform == 'darwin':
        with tempfile.TemporaryDirectory() as tmp:
            iconset = os.path.join(tmp, 'AppIcon.iconset')
            os.mkdir(iconset)
            for pt in (16, 32, 128, 256, 512):
                icon.resize((pt, pt), Image.LANCZOS).save(os.path.join(iconset, f'icon_{pt}x{pt}.png'))
                icon.resize((pt * 2, pt * 2), Image.LANCZOS).save(os.path.join(iconset, f'icon_{pt}x{pt}@2x.png'))
            subprocess.run(['iconutil', '-c', 'icns', iconset, '-o', os.path.join(HERE, 'AppIcon.icns')], check=True)
    else:
        print('AppIcon.icns left as it is (iconutil is macOS only)')

    # small icons: the tile edge to edge (no macOS margin); sharpened a touch so the letters stay readable
    tile = app_icon(mark, inset=0)
    small = lambda s: tile.resize((s, s), Image.LANCZOS).filter(ImageFilter.UnsharpMask(radius=0.6, percent=60)) if s <= 32 else tile.resize((s, s), Image.LANCZOS)
    ico = [small(s) for s in (16, 24, 32, 48, 64, 128, 256)]
    ico[-1].save(os.path.join(HERE, 'tnc.ico'), sizes=[(i.width, i.height) for i in ico], append_images=ico[:-1])

    save(template(mark, 18), 'menubar.png')
    save(template(mark, 36), 'menubar@2x.png')
    save(small(32), 'favicon-32.png')
    save(small(64), 'favicon-64.png')
    save(tile.resize((180, 180), Image.LANCZOS), 'apple-touch-icon.png')
    save(tile.resize((256, 256), Image.LANCZOS), 'tnc-256.png')
    print('wrote', ', '.join(sorted(f for f in os.listdir(HERE) if not f.endswith('.py') and f != 'source')))


if __name__ == '__main__':
    main()
