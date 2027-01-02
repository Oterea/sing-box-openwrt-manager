"""Generate the LuCI switch sprites with 8x8 coverage per output pixel."""
from math import ceil, sqrt
from pathlib import Path
from struct import pack
from zlib import compress, crc32

NAME = 'sing-box-openwrt-manager'
ASSETS = Path(__file__).resolve().parents[1] / ('luci-app-' + NAME) / 'htdocs/luci-static/resources' / NAME
SAMPLES = 8
POWER_HEIGHT = 36
POWER_GAP = 3


def cubic(t, a, b, c, d):
    u = 1 - t
    return a*u**3 + 3*b*u*u*t + 3*c*u*t*t + d*t**3


def track_edge(y):
    # Top-left quarter of the original 64 x 36 SVG, mirrored by draw().
    if y <= 5.3:
        return cubic((y / 5.3)**(1 / 3), 29, 17.5, 10.8, 5.5)

    # Solve the second Bezier segment for the scanline's y coordinate.
    lo, hi = 0., 1.
    for _ in range(32):
        t = (lo + hi) / 2
        if cubic(t, 5.3, 8.8, 13.2, 18) < y:
            lo = t
        else:
            hi = t
    return cubic((lo + hi) / 2, 5.5, 2, 0, 0)


def chunk(tag, data):
    return pack('>I', len(data)) + tag + data + pack('>I', crc32(tag + data))


def sprite(scale):
    # Switches, tab end caps and theme track. See style.css.
    width, height = 180 * scale, 260 * scale
    alpha = [bytearray(width) for _ in range(height)]

    def draw(x, y, w, h, thumb_gap=None, curve_width=None):
        curve_width = (curve_width or w) * scale
        w, h = w * scale, h * scale
        # Keep the sprite aligned to whole CSS pixels at every density.
        padding = (thumb_gap or 0) * scale
        radius = h / 2 - padding
        rows = []
        for j in range(h // 2):
            counts = [0] * w
            for sub in range(SAMPLES):
                sample_y = j + (sub + .5) / SAMPLES
                if thumb_gap is None:
                    left = track_edge(sample_y * 36 / h) * curve_width / 64
                elif sample_y > padding:
                    left = h / 2 - sqrt(radius**2 - (h / 2 - sample_y)**2)
                else:
                    continue
                start = ceil(left * SAMPLES - .5)
                for i in range(start, w * SAMPLES - start):
                    counts[i // SAMPLES] += 1
            row = bytes(round(255 * n / SAMPLES**2) for n in counts)
            rows.append(row)

        # Smooth coverage within this shape only. Clamp at the boundaries
        # to keep straight edges opaque and mirror the result vertically.
        for j, row in enumerate(rows):
            above, below = rows[max(0, j - 1)], rows[min(j + 1, len(rows) - 1)]
            smooth = bytearray(w)
            for i, opacity in enumerate(row):
                sides = row[max(0, i - 1)] + row[min(w - 1, i + 1)]
                smooth[i] = (4 * opacity + above[i] + below[i] + sides + 4) // 8
            for dy in (j, h - 1 - j):
                alpha[y * scale + dy][x * scale:x * scale + w] = smooth

    # Scale every thumb gap from the mobile power switch's proportions.
    for y, w, h in [(0, 64, POWER_HEIGHT), (40, 60, 32), (76, 42, 24)]:
        draw(0, y, w, h)
        gap = POWER_GAP * h / POWER_HEIGHT
        draw(68, y, h, h, thumb_gap=gap)

    # The theme switch uses its own masks at display size. A 54px curve
    # keeps the rounded ends within 0.05px of the 3px inset along the track.
    draw(122, 0, 58, 30, curve_width=54)
    draw(0, 224, 180, POWER_HEIGHT, curve_width=64)

    # Put each 22px end cap at the opposite edge of the sheet. CSS can
    # then extend the solid middle without stretching the rounded ends.
    cap = 22 * scale
    for y, h, curve in [(108, 40, 72), (152, 34, 62), (190, 28, 52)]:
        draw(0, y, 44, h, curve_width=curve)
        for row in alpha[y * scale:(y + h) * scale]:
            row[:] = row[cap:] + row[:cap]

    raw = bytearray()
    for row in alpha:
        raw.append(0)
        for opacity in row:
            raw.extend((255, opacity))
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', pack('>IIBBBBB', width, height, 8, 4, 0, 0, 0))
            + chunk(b'IDAT', compress(raw, 9)) + chunk(b'IEND', b''))


if __name__ == '__main__':
    (ASSETS / 'switch-3x.png').write_bytes(sprite(3))
