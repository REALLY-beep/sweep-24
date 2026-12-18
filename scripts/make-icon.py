"""Рисует иконку SWEEP (24) (стиль шильдика SWEEP-24): тёмный скруглённый квадрат, белая S, красная полоса.

Запуск: python scripts/make-icon.py
На выходе: build/icon.png (256×256) и desktop/icon.ico (16…256).
"""

from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
SS = 4  # суперсэмплинг
SIZE = 256
W = SIZE * SS

BG = (17, 17, 16, 255)
BG_EDGE = (46, 44, 40, 255)
WHITE = (242, 239, 231, 255)
RED = (215, 25, 33, 255)


def draw_icon() -> Image.Image:
    img = Image.new("RGBA", (W, W), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    pad = 6 * SS
    radius = 46 * SS
    # тень-подложка
    d.rounded_rectangle((pad, pad, W - pad, W - pad), radius=radius, fill=BG, outline=BG_EDGE, width=3 * SS)

    # едва заметная техническая сетка (рисуем на отдельном слое и композитим)
    grid = Image.new("RGBA", (W, W), (0, 0, 0, 0))
    gd = ImageDraw.Draw(grid)
    step = 31 * SS
    for x in range(pad + step, W - pad, step):
        gd.line((x, pad + 10 * SS, x, W - pad - 10 * SS), fill=(242, 239, 231, 14), width=SS)
    for y in range(pad + step, W - pad, step):
        gd.line((pad + 10 * SS, y, W - pad - 10 * SS, y), fill=(242, 239, 231, 14), width=SS)
    img = Image.alpha_composite(img, grid)

    d = ImageDraw.Draw(img)
    # красная полоса-подчёркивание внизу, как у BrandMark
    bar_h = 26 * SS
    bar_pad = 40 * SS
    bar_top = W - pad - 48 * SS
    d.rounded_rectangle(
        (bar_pad, bar_top, W - bar_pad, bar_top + bar_h),
        radius=7 * SS,
        fill=RED,
    )

    # буква S
    font = ImageFont.truetype(r"C:\Windows\Fonts\ariblk.ttf", 168 * SS)
    text = "S"
    bbox = d.textbbox((0, 0), text, font=font)
    tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]
    tx = (W - tw) // 2 - bbox[0]
    ty = int(W * 0.43) - th // 2 - bbox[1] - 6 * SS
    d.text((tx, ty), text, font=font, fill=WHITE)

    # красная точка «эфир» в правом верхнем углу
    dot_r = 9 * SS
    dot_cx = W - pad - 44 * SS
    dot_cy = pad + 44 * SS
    d.ellipse((dot_cx - dot_r, dot_cy - dot_r, dot_cx + dot_r, dot_cy + dot_r), fill=RED)

    return img.resize((SIZE, SIZE), Image.LANCZOS)


def main() -> None:
    icon = draw_icon()
    (ROOT / "build").mkdir(exist_ok=True)
    (ROOT / "desktop").mkdir(exist_ok=True)
    png_path = ROOT / "build" / "icon.png"
    ico_path = ROOT / "desktop" / "icon.ico"
    icon.save(png_path)
    icon.save(
        ico_path,
        format="ICO",
        sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)],
    )
    print(f"OK: {png_path} ({png_path.stat().st_size} bytes), {ico_path} ({ico_path.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
