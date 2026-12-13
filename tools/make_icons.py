"""Draws Leggle's icons: a red 2x4 brick (colour) and a black and white one.

    python tools/make_icons.py

Writes resources/images/menu_icon~color.png and menu_icon~bw.png (25x25, the
launcher size) and store/icon_80.png, icon_144.png and banner.png for the app store listing. Needs Pillow.

The brick is drawn in isometric projection at 12x size and scaled down; colours
are then snapped to the Pebble 64-colour palette (or black / white).
"""
import math
import os
import sys

from PIL import Image, ImageDraw, ImageFont

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')

# Pebble palette colours used by the colour icon.
RED = (255, 0, 0)          # GColorRed: top face
SUNSET = (255, 85, 85)     # GColorSunsetOrange: stud tops (lit)
DARK = (170, 0, 0)         # GColorDarkCandyAppleRed: front face
DARKER = (85, 0, 0)        # GColorBulgarianRose: end face, outlines
BLACK = (0, 0, 0)
WHITE = (255, 255, 255)

C30 = math.cos(math.radians(30))
S30 = 0.5


def project(x, y, z):
    """Brick units (1 = one stud pitch) to an unscaled 2D point; y goes back."""
    return ((x - y) * C30, (x + y) * S30 - z)


def brick(scale, size, colours, outline=None, line=0):
    """Draws the brick into a size x size RGBA image at the given scale."""
    top, stud_top, front, end = colours
    L, W, H = 4.0, 2.0, 1.2        # a 2x4 brick: 4 x 2 studs, 9.6 / 8 tall
    SR, SH = 0.30, 0.22            # stud radius and height
    # Bounding box of the projection, to centre it.
    pts = [project(x, y, z) for x in (0, L) for y in (0, W) for z in (0, H + SH)]
    minx = min(p[0] for p in pts)
    maxx = max(p[0] for p in pts)
    miny = min(p[1] for p in pts)
    maxy = max(p[1] for p in pts)
    k = scale
    ox = (size - (maxx - minx) * k) / 2 - minx * k
    oy = (size - (maxy - miny) * k) / 2 - miny * k

    def P(x, y, z):
        px, py = project(x, y, z)
        return (ox + px * k, oy + py * k)

    img = Image.new('RGBA', (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    lw = max(1, int(line * k)) if outline else 0

    def poly(points, fill):
        d.polygon(points, fill=fill)
        if outline:
            d.line(points + [points[0]], fill=outline, width=lw, joint='curve')

    # Visible faces: the long front side (y = W), the short end (x = L), top.
    poly([P(0, W, 0), P(L, W, 0), P(L, W, H), P(0, W, H)], front)
    poly([P(L, 0, 0), P(L, W, 0), P(L, W, H), P(L, 0, H)], end)
    poly([P(0, 0, H), P(L, 0, H), P(L, W, H), P(0, W, H)], top)

    # Studs, back to front so nearer ones overlap farther ones.
    centres = [(i + 0.5, j + 0.5) for i in range(4) for j in range(2)]
    centres.sort(key=lambda c: c[0] + c[1])
    for cx, cy in centres:
        n = 48
        ring = [(cx + SR * math.cos(2 * math.pi * t / n), cy + SR * math.sin(2 * math.pi * t / n)) for t in range(n)]
        base = [P(x, y, H) for x, y in ring]
        cap = [P(x, y, H + SH) for x, y in ring]
        # The side of the cylinder: hull of base and cap outlines.
        side = hull(base + cap)
        d.polygon(side, fill=front)
        if outline:
            d.line(side + [side[0]], fill=outline, width=lw, joint='curve')
        d.polygon(cap, fill=stud_top)
        if outline:
            d.line(cap + [cap[0]], fill=outline, width=lw, joint='curve')
    return img


def hull(points):
    pts = sorted(set(points))
    if len(pts) <= 2:
        return pts

    def cross(o, a, b):
        return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
    lower, upper = [], []
    for p in pts:
        while len(lower) >= 2 and cross(lower[-2], lower[-1], p) <= 0:
            lower.pop()
        lower.append(p)
    for p in reversed(pts):
        while len(upper) >= 2 and cross(upper[-2], upper[-1], p) <= 0:
            upper.pop()
        upper.append(p)
    return lower[:-1] + upper[:-1]


def snap(img, palette, alpha_cut=110):
    """Nearest palette colour per pixel; alpha becomes 0 or 255."""
    out = Image.new('RGBA', img.size, (0, 0, 0, 0))
    src = img.load()
    dst = out.load()
    for y in range(img.size[1]):
        for x in range(img.size[0]):
            r, g, b, a = src[x, y]
            if a < alpha_cut:
                continue
            # Undo premultiplication by the transparent black background.
            r, g, b = (min(255, c * 255 // a) for c in (r, g, b))
            best = min(palette, key=lambda c: (c[0] - r) ** 2 + (c[1] - g) ** 2 + (c[2] - b) ** 2)
            dst[x, y] = best + (255,)
    return out


def render(size, colours, palette, outline=None, line=0.0, ss=12):
    big = brick(size * ss / 6.4, size * ss, colours, outline, line)
    small = big.resize((size, size), Image.LANCZOS)
    small = premultiply(small)
    return snap(small, palette)


def premultiply(img):
    px = img.load()
    for y in range(img.size[1]):
        for x in range(img.size[0]):
            r, g, b, a = px[x, y]
            px[x, y] = (r * a // 255, g * a // 255, b * a // 255, a)
    return img


# Pixel-art schemes: top, stud top, stud shadow, front, end, outline, stud sprite.
COLOUR_SCHEME = dict(top=RED, stud=SUNSET, shade=DARK, front=DARK, end=DARKER, line=DARKER,
                     sprite=['.SS.', 'SSSS', '.dd.'])
BW_SCHEME = dict(top=WHITE, stud=WHITE, shade=BLACK, front=BLACK, end='dither', line=BLACK,
                 sprite=['.dd.', 'dSSd', '.dd.'])


def pixel_icon(c):
    """A 25x25 2x4 brick in 2:1 pixel-art isometric (studs 4 px apart)."""
    img = Image.new('RGBA', (25, 25), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    ax, ay, h = 8, 5, 5                     # back corner of the top face, side height
    A = (ax, ay)                            # back
    B = (ax + 16, ay + 8)                   # right (4 studs along x: +4,+2 each)
    C = (ax + 8, ay + 12)                   # front
    D = (ax - 8, ay + 4)                    # left (2 studs along y: -4,+2 each)

    def down(p):
        return (p[0], p[1] + h)
    # Front (long) side, end (short) side, then the top.
    d.polygon([D, C, down(C), down(D)], fill=c['front'] + (255,))
    if c['end'] == 'dither':
        d.polygon([C, B, down(B), down(C)], fill=WHITE + (255,))
        px = img.load()
        for y in range(25):
            for x in range(25):
                inside = C[0] <= x <= B[0] and C[1] - (x - C[0]) // 2 <= y <= C[1] + h - (x - C[0]) // 2
                if inside and (x + y) % 2:
                    px[x, y] = BLACK + (255,)
    else:
        d.polygon([C, B, down(B), down(C)], fill=c['end'] + (255,))
    d.polygon([A, B, C, D], fill=c['top'] + (255,))
    line = c['line'] + (255,)
    for p, q in ((A, B), (B, C), (C, D), (D, A), (D, down(D)), (C, down(C)), (B, down(B)),
                 (down(D), down(C)), (down(C), down(B))):
        d.line([p, q], fill=line)
    # Studs, back to front ('S' stud top, 'd' shadow or outline).
    px = img.load()
    sprite = c['sprite']
    for i, j in sorted(((i, j) for i in range(4) for j in range(2)), key=lambda t: t[0] + t[1]):
        cx = ax + 4 * (i - j)
        cy = ay + 2 * (i + j) + 2
        for sy, row in enumerate(sprite):
            for sx, ch in enumerate(row):
                if ch == '.':
                    continue
                x, y = cx - 2 + sx, cy - 2 + sy
                px[x, y] = (c['stud'] if ch == 'S' else c['shade']) + (255,)
    return img


def font(size):
    for name in ('bahnschrift.ttf', 'segoeuib.ttf', 'arialbd.ttf', 'DejaVuSans-Bold.ttf'):
        for folder in ('C:/Windows/Fonts', '/usr/share/fonts/truetype/dejavu', ''):
            try:
                return ImageFont.truetype(os.path.join(folder, name), size)
            except OSError:
                pass
    return ImageFont.load_default()


def banner(path):
    """720x320 store banner: the brick, the name, and a watch showing a step."""
    W, H = 720, 320
    img = Image.new('RGB', (W, H), (255, 236, 160))
    d = ImageDraw.Draw(img)
    # A row of studs along the bottom, like the top of a baseplate.
    for x in range(-10, W, 40):
        d.ellipse([x, H - 34, x + 28, H - 6], fill=(240, 205, 90))
    brick_img = render(160, (RED, SUNSET, DARK, DARKER), [RED, SUNSET, DARK, DARKER, BLACK],
                       outline=DARKER, line=0.04)
    img.paste(brick_img, (12, 60), brick_img)
    d.text((182, 70), 'Leggle', font=font(76), fill=(30, 30, 30))
    d.text((186, 166), 'LEGO instructions,', font=font(24), fill=(60, 60, 60))
    d.text((186, 196), 'step by step, on your Pebble', font=font(24), fill=(60, 60, 60))
    shot = os.path.join(ROOT, 'store', 'screenshots', 'emery', '5_parrot_zoom.png')
    if os.path.exists(shot):
        s = Image.open(shot).convert('RGB')
        s = s.resize((s.size[0] * 17 // 20, s.size[1] * 17 // 20), Image.LANCZOS)
        x, y = W - s.size[0] - 30, (H - s.size[1]) // 2 - 10
        d.rounded_rectangle([x - 14, y - 14, x + s.size[0] + 14, y + s.size[1] + 14], 24, fill=(40, 40, 40))
        img.paste(s, (x, y))
    img.save(path)


def main():
    colour = (RED, SUNSET, DARK, DARKER)
    pal = [RED, SUNSET, DARK, DARKER, BLACK]
    out = os.path.join(ROOT, 'resources', 'images')
    store = os.path.join(ROOT, 'store')
    os.makedirs(store, exist_ok=True)

    # The 25x25 launcher icons are pixel art: scaled down, the brick blurs.
    pixel_icon(COLOUR_SCHEME).save(os.path.join(out, 'menu_icon~color.png'))
    pixel_icon(BW_SCHEME).save(os.path.join(out, 'menu_icon~bw.png'))
    # App store icons: 80x80 (small) and 144x144 (large), and the banner.
    for s in (80, 144):
        render(s, colour, pal, outline=DARKER, line=0.04).save(os.path.join(store, 'icon_%d.png' % s))
    banner(os.path.join(store, 'banner.png'))
    print('icons written')


if __name__ == '__main__':
    sys.exit(main())
