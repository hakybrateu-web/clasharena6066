#!/usr/bin/env python3
"""Technical-only portrait enhancement; original photographs are never modified.

Usage (optional development utility, not needed to run the game):
    python3 scripts/enhance-portraits.py
Requires Pillow. The crops only change presentation, never facial features.
"""
from pathlib import Path
from PIL import Image, ImageEnhance, ImageFilter, ImageOps

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "public" / "assets" / "portraits"

# Square crops selected around the existing head/face in each source photo.
# The source pixels are retained; no generative fill or facial editing is done.
JOBS = (
    ("saicic-original.jpg", "saicic", (0, 35, 512, 547)),
    ("vucic-original.jpg", "vucic", (28, 15, 358, 345)),
)

for source_name, stem, crop in JOBS:
    source = OUT / source_name
    with Image.open(source) as im:
        im = ImageOps.exif_transpose(im).convert("RGB")
        portrait = im.crop(crop).resize((768, 768), Image.Resampling.LANCZOS)
        portrait = ImageEnhance.Brightness(portrait).enhance(1.03)
        portrait = ImageEnhance.Contrast(portrait).enhance(1.08)
        portrait = ImageEnhance.Color(portrait).enhance(1.04)
        portrait = portrait.filter(ImageFilter.UnsharpMask(radius=1.4, percent=80, threshold=3))
        portrait.save(OUT / f"{stem}-improved.jpg", "JPEG", quality=90, optimize=True, progressive=True)
        portrait.resize((384, 384), Image.Resampling.LANCZOS).save(
            OUT / f"{stem}-mobile.webp", "WEBP", quality=86, method=6
        )
        print(f"{source_name} -> {stem}-improved.jpg + {stem}-mobile.webp (originals unchanged)")
