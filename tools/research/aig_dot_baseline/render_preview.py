"""Render a bounded contact sheet from captured production SVGs (research only).

Uses an existing CairoSVG/Pillow environment; never runs or changes layout.
Individual SVGs remain the authoritative, zoomable visual baseline.
"""
import argparse
import io
import json
import re
from pathlib import Path
import xml.etree.ElementTree as ET

import cairosvg
from PIL import Image, ImageDraw


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--cases", default="shared-blif,structure,names,structure-focused")
    parser.add_argument("--output", default="preview.png")
    parser.add_argument("--detail", action="store_true", help="Show a 700x500 region around the node nearest the diagram centre")
    args = parser.parse_args()
    summary = json.loads((args.directory / "summary.json").read_text())
    selected = set(args.cases.split(","))
    records = [row for row in summary["cases"] if row["id"] in selected]
    if not records:
        raise ValueError("No requested cases in summary")
    cell_width, cell_height = 700, 580
    canvas = Image.new("RGB", (cell_width * 2, cell_height * ((len(records) + 1) // 2)), "white")
    draw = ImageDraw.Draw(canvas)
    for index, row in enumerate(records):
        x, y = (index % 2) * cell_width, (index // 2) * cell_height
        draw.rectangle((x, y, x + cell_width - 1, y + cell_height - 1), outline="#cbd5e1")
        draw.text((x + 15, y + 12), f'{row["id"]} / {row["viewStyle"]} / {row["status"]}', fill="#172554")
        svg_path = args.directory / row["directory"] / "scene.svg"
        if not svg_path.exists():
            draw.text((x + 15, y + 48), "No completed geometry (see failure.jsonl)", fill="#991b1b")
            continue
        svg = svg_path.read_bytes()
        view_box = ET.fromstring(svg).attrib.get("viewBox", "").split()
        if len(view_box) != 4:
            raise ValueError(f"Missing viewBox: {svg_path}")
        width, height = map(float, view_box[2:])
        if width <= 0 or height <= 0:
            raise ValueError(f"Invalid bounds: {svg_path}")
        region_label = f"bounds {width:g} x {height:g}"
        if args.detail:
            geometry = json.loads((svg_path.parent / "geometry.json").read_text())
            anchor = min(geometry["nodes"], key=lambda node:
                         (node["center"]["x"] - width / 2) ** 2 + (node["center"]["y"] - height / 2) ** 2)
            width, height = 700, 500
            left, top = anchor["center"]["x"] - width / 2, anchor["center"]["y"] - height / 2
            svg = re.sub(rb'viewBox="[^"]*"', f'viewBox="{left} {top} {width} {height}"'.encode(), svg, count=1)
            region_label = f"detail around {anchor['id']} at {left:g}, {top:g}"
        scale = min((cell_width - 32) / width, (cell_height - 76) / height)
        png = cairosvg.svg2png(bytestring=svg, output_width=max(1, round(width * scale)),
                              output_height=max(1, round(height * scale)), background_color="white")
        picture = Image.open(io.BytesIO(png)).convert("RGB")
        canvas.paste(picture, (x + (cell_width - picture.width) // 2, y + 45 + (cell_height - 76 - picture.height) // 2))
        draw.text((x + 15, y + cell_height - 20), region_label + "; full SVG is authoritative", fill="#475569")
    destination = args.directory / args.output
    if destination.exists():
        raise FileExistsError(destination)
    canvas.save(destination)
    print(json.dumps({"output": str(destination), "cases": len(records), "rasterizer": "CairoSVG; not browser timing"}))


if __name__ == "__main__":
    main()
