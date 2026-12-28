"""Generates the fonts the Live Activity panel's hopping dots are drawn in:
native/macos/live-activity/extension/GamutDot<Shape>.ttf, one per orb shape.

The panel's only moving part is a running timer (the system ticks timer texts
while the panel is open; nothing else moves, and a timer can't serve as a mask).
So each working dot is a timer text whose last digit is the dot itself: even
digits draw it at the top of its hop, odd digits resting. Clipped to that digit,
the dot flips once a second.

A glyph is one cell (1000 units) wide: the gap between two dots. The dot and its
hop keep orb-working.ts's proportions (dot 26, gap 35, hop 10 dot units), and
its outline is OrbOutline's (orb/OrbOutline.swift) for that shape. The line is
the cell tall (ascent 1000, descent 0); a resting dot sits on its middle.

Usage: python3 scripts/build-live-activity-fonts.py
"""

import math
import os

from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen

UPM = 1000
CELL = 1000
HALF_DOT = CELL * 26 / 35 / 2
HOP = CELL * 10 / 35
MIDDLE = UPM / 2
DIGITS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine']


# --- OrbOutline's points, in unit coordinates (y down), shape by shape.

def polar(count, point):
    return [point(i / count * math.pi * 2) for i in range(count)]


def regular(count, radius, dy=0.0):
    out = []
    for i in range(count):
        a = math.radians(-90 + i * 360 / count)
        out.append((radius * math.cos(a), radius * math.sin(a) + dy))
    return out


def arc(x, y, r, start, end, count):
    return [(x + r * math.cos(math.radians(start + (end - start) * k / count)),
             y + r * math.sin(math.radians(start + (end - start) * k / count))) for k in range(count + 1)]


def rounded(vertices, fraction, segments):
    out = []
    n = len(vertices)
    for i, v in enumerate(vertices):
        prev, nxt = vertices[(i - 1) % n], vertices[(i + 1) % n]
        a = (v[0] + (prev[0] - v[0]) * fraction, v[1] + (prev[1] - v[1]) * fraction)
        b = (v[0] + (nxt[0] - v[0]) * fraction, v[1] + (nxt[1] - v[1]) * fraction)
        for k in range(segments + 1):
            t = k / segments
            u = 1 - t
            out.append((u * u * a[0] + 2 * u * t * v[0] + t * t * b[0],
                        u * u * a[1] + 2 * u * t * v[1] + t * t * b[1]))
    return out


def signed_pow(value):
    return math.copysign(abs(value) ** (2 / 4.5), value)


SHAPES = {
    'circle': lambda: polar(128, lambda a: (0.96 * math.cos(a), 0.96 * math.sin(a))),
    'squircle': lambda: polar(128, lambda a: (0.9 * signed_pow(math.cos(a)), 0.9 * signed_pow(math.sin(a)))),
    'triangle': lambda: rounded(regular(3, 1.14, 0.17), 0.2, 14),
    'diamond': lambda: rounded(regular(4, 1), 0.2, 14),
    'hexagon': lambda: rounded(regular(6, 1), 0.18, 12),
    'pill': lambda: arc(0.36, 0, 0.6, -90, 90, 40) + arc(-0.36, 0, 0.6, 90, 270, 40),
    'arch': lambda: arc(0, -0.1, 0.82, 180, 360, 48) + arc(0.62, 0.72, 0.2, 0, 90, 12) + arc(-0.62, 0.72, 0.2, 90, 180, 12),
    'bloom': lambda: polar(180, lambda a: ((0.87 + 0.08 * math.cos(8 * a)) * math.cos(a),
                                           (0.87 + 0.08 * math.cos(8 * a)) * math.sin(a))),
}


def dot(points, raised):
    """The dot as a glyph: unit outline scaled to the dot, y flipped, centred in the cell."""
    centre = MIDDLE + (HOP if raised else 0)
    pen = TTGlyphPen(None)
    coords = [(round(CELL / 2 + x * HALF_DOT), round(centre - y * HALF_DOT)) for x, y in points]
    pen.moveTo(coords[0])
    for c in coords[1:]:
        pen.lineTo(c)
    pen.closePath()
    return pen.glyph()


def empty():
    return TTGlyphPen(None).glyph()


def build(shape):
    family = 'GamutDot' + shape.capitalize()
    points = SHAPES[shape]()
    names = ['.notdef', 'space', 'colon'] + DIGITS
    glyphs = {'.notdef': empty(), 'space': empty(), 'colon': empty()}
    for value, name in enumerate(DIGITS):
        glyphs[name] = dot(points, raised=value % 2 == 0)

    fb = FontBuilder(UPM, isTTF=True)
    fb.setupGlyphOrder(names)
    cmap = {ord(' '): 'space', ord(':'): 'colon'}
    cmap.update({ord(str(value)): name for value, name in enumerate(DIGITS)})
    fb.setupCharacterMap(cmap)
    fb.setupGlyf(glyphs)
    # A glyph's left side bearing must be its outline's left edge, or the
    # outline is shifted to it (off centre in its cell).
    glyf = fb.font['glyf']
    metrics = {}
    for name in names:
        glyph = glyf[name]
        glyph.recalcBounds(glyf)
        metrics[name] = (CELL, getattr(glyph, 'xMin', 0))
    fb.setupHorizontalMetrics(metrics)
    fb.setupHorizontalHeader(ascent=UPM, descent=0)
    fb.setupOS2(sTypoAscender=UPM, sTypoDescender=0, usWinAscent=UPM, usWinDescent=0)
    fb.setupNameTable({'familyName': family, 'styleName': 'Regular', 'psName': family})
    fb.setupPost()
    out = os.path.join(os.path.dirname(__file__), '..', 'native', 'macos', 'live-activity', 'extension', f'{family}.ttf')
    fb.save(out)
    print(f'Wrote {os.path.normpath(out)}')


for name in SHAPES:
    build(name)
