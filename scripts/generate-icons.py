#!/usr/bin/env python3
"""ARJO Rename icon: glossy red rename tag with a gold ring on glossy
black. No white anywhere (highlight channels are capped)."""
from PIL import Image, ImageDraw, ImageFilter
import math
import os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
S = 1024


def lerp(a, b, t):
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))


def vertical_gradient(size, top, bottom):
    img = Image.new("RGB", (1, size))
    for y in range(size):
        img.putpixel((0, y), lerp(top, bottom, y / max(1, size - 1)))
    return img.resize((size, size))


def draw_icon(pad_fraction=0.0):
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    # Glossy black rounded-square body, red rim light at the top.
    body = vertical_gradient(S, (38, 10, 14), (8, 8, 10)).convert("RGBA")
    mask = Image.new("L", (S, S), 0)
    md = ImageDraw.Draw(mask)
    inset = int(S * pad_fraction)
    md.rounded_rectangle([inset, inset, S - inset, S - inset],
                         radius=int(S * 0.20), fill=255)
    img.paste(body, (0, 0), mask)
    d = ImageDraw.Draw(img, "RGBA")
    d.rounded_rectangle([inset + 6, inset + 6, S - inset - 6, S - inset - 6],
                        radius=int(S * 0.20), outline=(200, 16, 46, 255), width=10)
    # Top gloss sweep (warm, never white).
    gloss = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    gd = ImageDraw.Draw(gloss)
    gd.ellipse([-S * 0.25, -S * 0.55, S * 1.05, S * 0.28], fill=(255, 120, 110, 46))
    gloss.putalpha(Image.composite(gloss.split()[3], Image.new("L", (S, S), 0), mask))
    img.alpha_composite(gloss.filter(ImageFilter.GaussianBlur(30)))
    d = ImageDraw.Draw(img, "RGBA")

    # Rename tag: rotated rounded rectangle with a pointed left end.
    cx, cy = S * 0.52, S * 0.54
    w, h = S * (0.62 - pad_fraction), S * (0.40 - pad_fraction * 0.7)
    angle = math.radians(-24)

    def rot(x, y):
        return (cx + x * math.cos(angle) - y * math.sin(angle),
                cy + x * math.sin(angle) + y * math.cos(angle))

    tag = [rot(-w / 2, 0), rot(-w / 2 + h * 0.42, -h / 2), rot(w / 2, -h / 2),
           rot(w / 2, h / 2), rot(-w / 2 + h * 0.42, h / 2)]
    # Soft shadow, then glossy red fill via a clipped gradient.
    shadow = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    ImageDraw.Draw(shadow).polygon([(x, y + 22) for x, y in tag], fill=(0, 0, 0, 170))
    img.alpha_composite(shadow.filter(ImageFilter.GaussianBlur(24)))
    tag_mask = Image.new("L", (S, S), 0)
    ImageDraw.Draw(tag_mask).polygon(tag, fill=255)
    red = vertical_gradient(S, (232, 24, 54), (128, 6, 26)).convert("RGBA")
    img.paste(red, (0, 0), tag_mask)
    d = ImageDraw.Draw(img, "RGBA")
    d.line(tag + [tag[0]], fill=(255, 199, 84, 255), width=12, joint="curve")
    # Gloss stripe across the tag.
    stripe = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    sd = ImageDraw.Draw(stripe)
    sd.polygon([rot(-w / 2, -h * 0.10), rot(w / 2, -h / 2),
                rot(w / 2, -h * 0.16), rot(-w / 2 + h * 0.3, h * 0.12)],
               fill=(255, 140, 120, 70))
    stripe.putalpha(Image.composite(stripe.split()[3], Image.new("L", (S, S), 0), tag_mask))
    img.alpha_composite(stripe.filter(ImageFilter.GaussianBlur(16)))
    d = ImageDraw.Draw(img, "RGBA")

    # Gold ring through the tag hole.
    hx, hy = rot(-w / 2 + h * 0.30, 0)
    r_out, r_in = h * 0.20, h * 0.115
    d.ellipse([hx - r_out, hy - r_out, hx + r_out, hy + r_out], fill=(242, 193, 78, 255))
    d.ellipse([hx - r_in, hy - r_in, hx + r_in, hy + r_in], fill=(24, 6, 10, 255))
    d.arc([hx - r_out, hy - r_out, hx + r_out, hy + r_out], start=200, end=320,
          fill=(255, 226, 140, 255), width=10)

    # Two gold "name lines" and a rename arrow on the tag.
    for i, frac in enumerate((0.62, 0.44)):
        y = -h * 0.16 + i * h * 0.30
        x0, x1 = -w * 0.02, -w * 0.02 + w * frac * 0.72
        d.line([rot(x0, y), rot(x1, y)], fill=(255, 215, 106, 255), width=int(h * 0.085))
    ax, ay = rot(w * 0.30, h * 0.30)
    bx, by = rot(w * 0.44, h * 0.30)
    d.line([(ax, ay), (bx, by)], fill=(255, 215, 106, 255), width=int(h * 0.07))
    tip = rot(w * 0.44, h * 0.30)
    left = rot(w * 0.36, h * 0.18)
    right = rot(w * 0.36, h * 0.42)
    d.polygon([tip, left, right], fill=(255, 215, 106, 255))
    return img


def main():
    icon = draw_icon(0.0)
    icon.resize((1024, 1024), Image.LANCZOS).save(os.path.join(ROOT, "icon-1024.png"))
    icon.resize((512, 512), Image.LANCZOS).save(os.path.join(ROOT, "icon-512.png"))
    icon.resize((192, 192), Image.LANCZOS).save(os.path.join(ROOT, "icon-192.png"))
    maskable = draw_icon(0.12)
    maskable.resize((512, 512), Image.LANCZOS).save(
        os.path.join(ROOT, "icon-maskable-512.png"))
    # Contact sheet at launcher sizes for visual inspection.
    sheet = Image.new("RGBA", (512 + 192 + 96 + 48 + 40, 552), (16, 16, 20, 255))
    x = 10
    for size in (512, 192, 96, 48):
        sheet.alpha_composite(icon.resize((size, size), Image.LANCZOS), (x, 20))
        x += size + 10
    sheet.save(os.path.join(ROOT, "icon-contact-sheet.png"))
    print("icons written")


if __name__ == "__main__":
    main()
