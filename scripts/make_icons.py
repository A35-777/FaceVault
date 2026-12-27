"""Generate FaceVault app icons (brand mark: face inside viewfinder brackets)."""
from __future__ import annotations

from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parent.parent


def _lerp(a, b, t):
    return tuple(int(round(a[i] + (b[i] - a[i]) * t)) for i in range(3))


def make_icon(size: int = 1024, rounded: bool = True, padding_ratio: float = 0.0) -> Image.Image:
    s = 2048
    canvas = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    # diagonal gradient: indigo -> violet -> coral
    grad = Image.new("RGB", (s, s))
    px = grad.load()
    c1, c2, c3 = (83, 76, 245), (142, 86, 245), (255, 122, 108)
    for y in range(0, s, 4):
        for x in range(0, s, 4):
            t = (x + y) / (2 * (s - 1))
            col = _lerp(c1, c2, t / 0.62) if t < 0.62 else _lerp(c2, c3, (t - 0.62) / 0.38)
            for dy in range(4):
                for dx in range(4):
                    if x + dx < s and y + dy < s:
                        px[x + dx, y + dy] = col
    mask = Image.new("L", (s, s), 0)
    md = ImageDraw.Draw(mask)
    if rounded:
        md.rounded_rectangle([0, 0, s - 1, s - 1], radius=int(s * 0.235), fill=255)
    else:
        md.rectangle([0, 0, s, s], fill=255)
    canvas.paste(grad, (0, 0), mask)
    d = ImageDraw.Draw(canvas)
    # subtle inner glow
    glow = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    gd.ellipse([s * 0.08, -s * 0.25, s * 0.85, s * 0.55], fill=(255, 255, 255, 46))
    glow = glow.filter(ImageFilter.GaussianBlur(120))
    glow.putalpha(Image.composite(glow.split()[3], Image.new("L", (s, s), 0), mask))
    canvas.alpha_composite(glow)

    # Scale artwork inward for maskable / padding
    pad = int(s * (padding_ratio + (0.06 if rounded else 0.0)))
    inner = s - 2 * pad
    d = ImageDraw.Draw(canvas)

    def P(x, y):
        return (pad + x * inner, pad + y * inner)

    white = (255, 255, 255, 255)
    # viewfinder corners
    inset, arm, thick = 0.105, 0.155, 0.058
    r = 0.055 * inner
    for cx, cy, sx, sy in [(inset, inset, 1, 1), (1 - inset, inset, -1, 1), (inset, 1 - inset, 1, -1), (1 - inset, 1 - inset, -1, -1)]:
        x0, y0 = P(cx, cy)
        hx, hy = P(cx + sx * arm, cy)
        vx, vy = P(cx, cy + sy * arm)
        d.line([(hx, y0), (x0, y0), (x0, vy)], fill=white, width=int(thick * inner), joint="curve")
        # round caps
        rad = thick * inner / 2
        for (px_, py_) in [(hx, y0), (x0, vy)]:
            d.ellipse([px_ - rad, py_ - rad, px_ + rad, py_ + rad], fill=white)
    # stylised face: head outline, eyes, smile
    cx, cy = P(0.5, 0.5)
    hr = 0.185 * inner
    lw = int(0.046 * inner)
    d.ellipse([cx - hr, cy - hr, cx + hr, cy + hr], outline=white, width=lw)
    eye_r = 0.026 * inner
    ey = cy - 0.045 * inner
    for ex in (cx - 0.065 * inner, cx + 0.065 * inner):
        d.ellipse([ex - eye_r, ey - eye_r, ex + eye_r, ey + eye_r], fill=white)
    # smile arc
    sm = 0.075 * inner
    d.arc([cx - sm, cy - sm * 0.35, cx + sm, cy + sm * 1.35], start=25, end=155, fill=white, width=lw - int(0.008 * inner))
    # small sparkle dot top-right inside
    sr = 0.021 * inner
    sx_, sy_ = P(0.775, 0.29)
    d.ellipse([sx_ - sr, sy_ - sr, sx_ + sr, sy_ + sr], fill=(255, 255, 255, 235))

    out = canvas.resize((size, size), Image.Resampling.LANCZOS)
    return out


def main() -> None:
    icons = ROOT / "static" / "icons"
    assets = ROOT / "assets"
    icons.mkdir(parents=True, exist_ok=True)
    assets.mkdir(parents=True, exist_ok=True)
    base = make_icon(1024, rounded=True)
    base.save(assets / "logo.png")
    make_icon(512, rounded=True).save(icons / "icon-512.png")
    make_icon(192, rounded=True).save(icons / "icon-192.png")
    make_icon(512, rounded=False, padding_ratio=0.12).save(icons / "maskable-512.png")
    make_icon(180, rounded=True).save(icons / "apple-touch-icon.png")
    make_icon(64, rounded=True).save(icons / "icon-64.png")
    # ICO with multiple sizes
    sizes = [16, 24, 32, 48, 64, 128, 256]
    ico_images = [make_icon(sz, rounded=True) for sz in sizes]
    ico_images[-1].save(assets / "icon.ico", format="ICO", sizes=[(sz, sz) for sz in sizes])
    ico_images[-1].save(ROOT / "static" / "favicon.ico", format="ICO", sizes=[(sz, sz) for sz in sizes])
    print("icons written")


if __name__ == "__main__":
    main()
