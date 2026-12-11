#!/usr/bin/env python3
"""Writes the 1024x1024 placeholder app icon (white play triangle on teal). Stdlib only.

Usage: python3 tools/make_icon.py App/Assets.xcassets/AppIcon.appiconset/icon.png
Replace icon.png with your own 1024x1024 PNG any time (and drop this step from the workflow).
"""
import struct
import sys
import zlib

W = H = 1024
TOP, BOTTOM = (20, 184, 166), (15, 76, 92)  # teal gradient
WHITE = (255, 255, 255)
TRI = ((400, 300), (400, 724), (764, 512))


def edge(a, b, x, y):
    return (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0])


def inside(x, y):
    a, b, c = TRI
    d1, d2, d3 = edge(a, b, x, y), edge(b, c, x, y), edge(c, a, x, y)
    return (d1 >= 0 and d2 >= 0 and d3 >= 0) or (d1 <= 0 and d2 <= 0 and d3 <= 0)


def chunk(kind, data):
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)


def main(out):
    raw = bytearray()
    for y in range(H):
        t = y / (H - 1)
        bg = bytes(round(TOP[i] + (BOTTOM[i] - TOP[i]) * t) for i in range(3))
        raw.append(0)
        row = bytearray(bg * W)
        # only scan the triangle's bounding box
        if 300 <= y <= 724:
            for x in range(400, 765):
                if inside(x, y):
                    row[x * 3:x * 3 + 3] = bytes(WHITE)
        raw += row
    png = (b"\x89PNG\r\n\x1a\n"
           + chunk(b"IHDR", struct.pack(">IIBBBBB", W, H, 8, 2, 0, 0, 0))
           + chunk(b"IDAT", zlib.compress(bytes(raw), 9))
           + chunk(b"IEND", b""))
    with open(out, "wb") as f:
        f.write(png)


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "icon.png")
