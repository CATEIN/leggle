#!/usr/bin/env python3
"""Puts PNG screenshots side by side (no dependencies).

    python tools/contact_sheet.py out.png a.png b.png c.png
"""
import struct
import sys
import zlib


def read_png(path):
    data = open(path, 'rb').read()
    i, w, h, ctype, idat, palette = 8, 0, 0, 0, b'', None
    while i < len(data):
        n = struct.unpack('>I', data[i:i + 4])[0]
        kind, body = data[i + 4:i + 8], data[i + 8:i + 8 + n]
        if kind == b'IHDR':
            w, h, depth, ctype = struct.unpack('>IIBB', body[:10])
            if depth != 8:
                raise ValueError('%s: only 8-bit PNGs are supported' % path)
        elif kind == b'PLTE':
            palette = [tuple(body[k:k + 3]) for k in range(0, len(body), 3)]
        elif kind == b'IDAT':
            idat += body
        i += 12 + n
    raw = zlib.decompress(idat)
    ch = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[ctype]
    stride = w * ch
    rows, prev, o = [], bytearray(stride), 0
    for _ in range(h):
        f = raw[o]
        line = bytearray(raw[o + 1:o + 1 + stride])
        o += 1 + stride
        for x in range(stride):
            a = line[x - ch] if x >= ch else 0
            b = prev[x]
            c = prev[x - ch] if x >= ch else 0
            if f == 1:
                line[x] = (line[x] + a) & 255
            elif f == 2:
                line[x] = (line[x] + b) & 255
            elif f == 3:
                line[x] = (line[x] + (a + b) // 2) & 255
            elif f == 4:
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                line[x] = (line[x] + (a if pa <= pb and pa <= pc else b if pb <= pc else c)) & 255
        if ctype == 3:
            rows.append([palette[v] for v in line])
        elif ch >= 3:
            rows.append([tuple(line[x * ch:x * ch + 3]) for x in range(w)])
        else:
            rows.append([(line[x * ch],) * 3 for x in range(w)])
        prev = line
    return w, h, rows


def write_png(path, w, h, rgb_rows):
    raw = b''.join(b'\x00' + bytes(r) for r in rgb_rows)

    def chunk(kind, body):
        return struct.pack('>I', len(body)) + kind + body + struct.pack('>I', zlib.crc32(kind + body) & 0xffffffff)
    open(path, 'wb').write(b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0)) +
                           chunk(b'IDAT', zlib.compress(raw)) + chunk(b'IEND', b''))


def main():
    out, files = sys.argv[1], sys.argv[2:]
    images = [read_png(f) for f in files]
    gap = 8
    W = sum(i[0] for i in images) + gap * (len(images) - 1)
    H = max(i[1] for i in images)
    rows = []
    for y in range(H):
        row = bytearray()
        for k, (w, h, px) in enumerate(images):
            for x in range(w):
                row += bytes(px[y][x]) if y < h else b'\x90\x90\x90'
            if k < len(images) - 1:
                row += b'\x90\x90\x90' * gap
        rows.append(row)
    write_png(out, W, H, rows)
    print(out)


if __name__ == '__main__':
    main()
