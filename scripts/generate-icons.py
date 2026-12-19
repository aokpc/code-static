#!/usr/bin/env python3
"""public/icon.svg と同じ意匠でPNGアイコンを生成する（外部素材なし、PIL描画）。

使い方: python3 scripts/generate-icons.py
出力: public/icons/icon-{64,192,256,512}.png, maskable-512.png,
      apple-touch-icon.png,
      public/favicon-32.png
"""
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
SS = 4  # スーパーサンプリング倍率


def draw(size: int, maskable: bool = False) -> Image.Image:
    s = size * SS
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    bg = (30, 30, 30, 255)        # #1e1e1e
    blue = (0, 122, 204, 255)     # #007acc
    teal = (78, 201, 176, 255)    # #4ec9b0
    fg = (212, 212, 212, 255)     # #d4d4d4
    u = s / 512  # SVG座標系(512)からの換算

    if maskable:
        # フルブリード背景 + セーフゾーン(中央80%)内に意匠を収める
        d.rectangle([0, 0, s, s], fill=bg)
        scale, off = 0.78, 0.11 * s
    else:
        d.rounded_rectangle([0, 0, s - 1, s - 1], radius=96 * u, fill=bg)
        scale, off = 1.0, 0.0

    def p(x: float, y: float) -> tuple[float, float]:
        return (off + x * u * scale, off + y * u * scale)

    def w(v: float) -> int:
        return max(1, round(v * u * scale))

    # 内枠
    x0, y0 = p(56, 56)
    x1, y1 = p(456, 456)
    d.rounded_rectangle([x0, y0, x1, y1], radius=64 * u * scale,
                        outline=blue, width=w(20))
    # プロンプトの山形 ">"
    pts = [p(150, 176), p(246, 256), p(150, 336)]
    d.line(pts, fill=teal, width=w(44), joint="curve")
    for cx, cy in (pts[0], pts[2]):
        r = w(44) / 2
        d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=teal)
    # アンダースコア "_"
    ax, ay = p(282, 340)
    bx, by = p(378, 340)
    d.line([(ax, ay), (bx, by)], fill=fg, width=w(44))
    for cx, cy in ((ax, ay), (bx, by)):
        r = w(44) / 2
        d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=fg)

    return img.resize((size, size), Image.LANCZOS)


def main() -> None:
    icons = ROOT / "public" / "icons"
    icons.mkdir(parents=True, exist_ok=True)
    # icon-64/256はDropbox Brandingタブ用
    draw(64).save(icons / "icon-64.png")
    draw(192).save(icons / "icon-192.png")
    draw(256).save(icons / "icon-256.png")
    draw(512).save(icons / "icon-512.png")
    draw(512, maskable=True).save(icons / "maskable-512.png")
    draw(180).save(icons / "apple-touch-icon.png")
    draw(32).save(ROOT / "public" / "favicon-32.png")
    print("icons generated")


if __name__ == "__main__":
    main()
