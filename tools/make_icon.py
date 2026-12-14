#!/usr/bin/env python3
"""Writes the 1024x1024 app icon: a red outlined play triangle on black. Stdlib only.

Usage: python3 tools/make_icon.py App/Assets.xcassets/AppIcon.appiconset/icon.png

The design is drawn on a 100x100 grid and scaled up. iOS rounds the corners itself,
so the PNG is a full, opaque square.
"""
import math
import struct
import sys
import zlib

W = H = 1024
S = W / 100  # design grid -> pixels
BG = (15, 15, 15)      # #0F0F0F
RED = (230, 33, 23)    # #E62117
TRI = [(38 * S, 30 * S), (38 * S, 70 * S), (72 * S, 50 * S)]
HALF = 7 * S / 2       # half the stroke width


def seg_dist(px, py, a, b):
    ax, ay = a
    dx, dy = b[0] - ax, b[1] - ay
    t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
    return math.hypot(px - ax - t * dx, py - ay - t * dy)


def coverage(x, y):
    # Distance from the pixel centre to the triangle's outline. Measuring to the
    # segments (not lines) gives the round joins of stroke-linejoin="round".
    cx, cy = x + 0.5, y + 0.5
    d = min(seg_dist(cx, cy, TRI[i], TRI[(i + 1) % 3]) for i in range(3))
    return max(0.0, min(1.0, HALF - d + 0.5))  # ~1 px anti-aliased edge


def chunk(kind, data):
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)


def main(out):
    xs = [p[0] for p in TRI]
    ys = [p[1] for p in TRI]
    x0, x1 = int(min(xs) - HALF - 2), int(max(xs) + HALF + 2)
    y0, y1 = int(min(ys) - HALF - 2), int(max(ys) + HALF + 2)
    raw = bytearray()
    for y in range(H):
        raw.append(0)
        row = bytearray(bytes(BG) * W)
        if y0 <= y <= y1:  # only scan the outline's bounding box
            for x in range(x0, x1 + 1):
                c = coverage(x, y)
                if c > 0:
                    row[x * 3:x * 3 + 3] = bytes(round(BG[i] + (RED[i] - BG[i]) * c) for i in range(3))
        raw += row
    png = (b"\x89PNG\r\n\x1a\n"
           + chunk(b"IHDR", struct.pack(">IIBBBBB", W, H, 8, 2, 0, 0, 0))
           + chunk(b"IDAT", zlib.compress(bytes(raw), 9))
           + chunk(b"IEND", b""))
    with open(out, "wb") as f:
        f.write(png)


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "icon.png")
