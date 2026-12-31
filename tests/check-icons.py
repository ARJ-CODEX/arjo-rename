#!/usr/bin/env python3
"""Icon law: distinct sizes present, no white anywhere in the icon."""
import os
import sys

from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
failed = False
for name, size in [("icon-192.png", 192), ("icon-512.png", 512),
                   ("icon-1024.png", 1024), ("icon-maskable-512.png", 512)]:
    path = os.path.join(ROOT, name)
    img = Image.open(path).convert("RGBA")
    white = sum(1 for r, g, b, a in img.getdata()
                if a > 200 and r > 240 and g > 240 and b > 240)
    ok = img.size == (size, size) and white == 0
    print(name, img.size, "white-ish px", white, "OK" if ok else "FAIL")
    failed = failed or not ok
sys.exit(1 if failed else 0)
