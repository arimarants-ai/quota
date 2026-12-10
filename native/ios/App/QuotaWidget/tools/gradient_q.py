#!/usr/bin/env python3
"""Recolour the Q mascot's flat green body with the logo's green gradient.

Reads the flat-green cut-outs in tools/flat/ and writes the gradient versions over the
PNGs in Assets.xcassets (same file names). Only the body green changes: the black
outline, face, mouth, eyes and props keep their colours, and the body keeps its own
light and dark shading.

How: a pixel's "body-ness" is a soft weight from its hue (green), saturation and
brightness, so anti-aliased edges blend instead of leaving a halo. Each body pixel's
angle around the body's centre picks a point on the logo gradient, deep green on one
side to bright green on the other (a cosine sweep, so there is no seam where the ends
meet). The pixel's shading (its brightness against the body's median) is then applied
on top of that colour.

Run from anywhere:  python3 gradient_q.py            (all poses)
                    python3 gradient_q.py --keep NAME.png ...   (leave those flat)
Needs Pillow and numpy.
"""
import sys
from pathlib import Path

import numpy as np
from PIL import Image

HERE = Path(__file__).resolve().parent
FLAT = HERE / "flat"
ASSETS = HERE.parent / "Assets.xcassets"

# The logo ring's stops, deep to bright (app/icon-src.svg).
STOPS = ["0B5A34", "0E6338", "106B3C", "137441", "157D45", "188549", "1A8E4D",
         "1D9752", "209F56", "22A85A", "25B05E", "27B962", "2AC267", "2CCA6B", "2FD36F"]
STOPS = np.array([[int(h[i:i + 2], 16) / 255 for i in (0, 2, 4)] for h in STOPS])

# Where the bright end of the sweep points (degrees, 0 = right, 90 = up): the top left,
# where the art's own highlights are.
BRIGHT_ANGLE = 135
# How far down the ring the deep side reaches (0 = the very deepest stop). The deepest
# stops sit too close to the black outline and the dark mouth, so the body starts a little in.
LOW = 0.2


def smoothstep(e0, e1, x):
    t = np.clip((x - e0) / (e1 - e0), 0, 1)
    return t * t * (3 - 2 * t)


def gradient(t):
    """t in 0..1 -> RGB along the logo stops."""
    x = np.clip(t, 0, 1) * (len(STOPS) - 1)
    i = np.minimum(x.astype(int), len(STOPS) - 2)
    f = (x - i)[..., None]
    return STOPS[i] * (1 - f) + STOPS[i + 1] * f


def hsv(rgb):
    mx, mn = rgb.max(-1), rgb.min(-1)
    d = mx - mn
    r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]
    with np.errstate(divide="ignore", invalid="ignore"):
        h = np.where(mx == r, (g - b) / d % 6, np.where(mx == g, (b - r) / d + 2, (r - g) / d + 4)) * 60
        s = np.where(mx > 0, d / mx, 0)
    return np.nan_to_num(h), s, mx


def body_weight(rgb, alpha):
    h, s, v = hsv(rgb)
    # Green hue, 80-160 degrees, soft at both ends. The flat body sits around 105-120.
    hue = smoothstep(65, 85, h) * (1 - smoothstep(155, 175, h))
    sat = smoothstep(0.18, 0.35, s)   # leaves greys (shadows, the duffel bag) alone
    val = smoothstep(0.22, 0.38, v)   # leaves near-black (outline, the dark doorway) alone
    return hue * sat * val * (alpha > 0)


def recolour(img):
    a = np.asarray(img.convert("RGBA")).astype(float) / 255
    rgb, alpha = a[..., :3], a[..., 3]
    w = body_weight(rgb, alpha)

    core = w > 0.9
    ys, xs = np.nonzero(core)
    cy, cx = ys.mean(), xs.mean()
    yy, xx = np.mgrid[0:rgb.shape[0], 0:rgb.shape[1]]
    ang = np.arctan2(-(yy - cy), xx - cx)                      # y up
    t = (1 + np.cos(ang - np.radians(BRIGHT_ANGLE))) / 2       # 1 at the bright side
    base = gradient(LOW + (1 - LOW) * t)

    lum = rgb @ np.array([0.2126, 0.7152, 0.0722])
    shade = lum / np.median(lum[core])
    # Darker than the median: scale the colour down. Lighter: lift it towards white.
    dark = base * np.minimum(shade, 1)[..., None]
    lift = np.clip(shade - 1, 0, 1)[..., None]
    out = np.where(shade[..., None] > 1, base + (1 - base) * lift * 0.9, dark)

    mixed = rgb * (1 - w[..., None]) + out * w[..., None]
    res = np.dstack([mixed, alpha])
    return Image.fromarray((np.clip(res, 0, 1) * 255 + 0.5).astype(np.uint8))


def main(keep):
    for src in sorted(FLAT.glob("*.png")):
        dst = next(ASSETS.glob(f"*/{src.name}"))
        img = Image.open(src)
        out = img if src.name in keep else recolour(img)
        out.save(dst, optimize=True)
        print(("kept flat " if src.name in keep else "gradient  ") + dst.relative_to(ASSETS).as_posix())


if __name__ == "__main__":
    args = sys.argv[1:]
    main(set(args[args.index("--keep") + 1:]) if "--keep" in args else set())
