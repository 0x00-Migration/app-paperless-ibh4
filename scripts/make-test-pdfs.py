#!/usr/bin/env python3
"""生成比赛验收用的扫描件（纯图片页，无文字层）。

每页都是先画成位图再写入 PDF，因此不存在可选中的文字层；
用 pypdf 重新提取文本必须为空，作为交付前的自检。
"""

from __future__ import annotations

import random
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont
from pypdf import PdfReader

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "test-data"

PAGES = [
    {
        "file": "scan-01-marker.pdf",
        "title": "ARCHIVE SHEET",
        "lines": ["ZORBLAX-7731", "Quarterly filing copy", "Page 1 of 1"],
        "noise": 1,
    },
    {
        "file": "scan-02-match.pdf",
        "title": "SUPPLIER RECEIPT",
        "lines": ["INVOICE-ARCHIVE", "QUIBBERT-4820", "Total 42.00"],
        "noise": 2,
    },
    {
        "file": "scan-03-nomatch.pdf",
        "title": "GENERAL MEMO",
        "lines": ["MEMO-9915", "Team offsite notes", "Please recycle"],
        "noise": 3,
    },
]


def font(size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    for candidate in (
        "/System/Library/Fonts/Supplemental/Arial.ttf",
        "/System/Library/Fonts/Helvetica.ttc",
        "/Library/Fonts/Arial.ttf",
    ):
        if Path(candidate).exists():
            try:
                return ImageFont.truetype(candidate, size)
            except OSError:
                continue
    return ImageFont.load_default()


def render(page: dict) -> Image.Image:
    W, H = 1654, 2339  # A4 @200dpi
    img = Image.new("RGB", (W, H), (250, 249, 246))
    draw = ImageDraw.Draw(img)
    rnd = random.Random(page["noise"])

    # 纸张纹理：轻微噪点，模拟扫描
    for _ in range(9000):
        x, y = rnd.randrange(W), rnd.randrange(H)
        v = rnd.randrange(228, 252)
        draw.point((x, y), fill=(v, v, v - 2))

    y = 260
    draw.text((220, y), page["title"], font=font(64), fill=(28, 28, 34))
    y += 140
    draw.line((220, y, W - 220, y), fill=(70, 70, 80), width=3)
    y += 120
    for line in page["lines"]:
        draw.text((220, y), line, font=font(78), fill=(20, 20, 26))
        y += 150

    # 页脚横线与“签名”
    draw.line((220, H - 320, W - 220, H - 320), fill=(120, 120, 130), width=2)
    draw.text((220, H - 270), "Scanned copy - no text layer", font=font(34), fill=(90, 90, 100))
    return img


def main() -> int:
    OUT.mkdir(parents=True, exist_ok=True)
    for page in PAGES:
        img = render(page)
        path = OUT / page["file"]
        img.save(path, "PDF", resolution=200.0, save_all=False)
        text = "".join((p.extract_text() or "") for p in PdfReader(path).pages).strip()
        if text:
            raise SystemExit(f"{path.name} 含文字层：{text[:80]!r}")
        print(f"ok {path.name}  {path.stat().st_size // 1024} KB  无文字层")
    return 0


if __name__ == "__main__":
    sys.exit(main())
