"""Bounded side-by-side SVG previews; preserves the original exported geometry."""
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
    parser.add_argument("--case", default="epfl-adder")
    parser.add_argument("--view", default="abc")
    parser.add_argument("--output", default="comparison.png")
    parser.add_argument("--detail-only", action="store_true")
    parser.add_argument("--previous-directory", type=Path)
    args = parser.parse_args()
    rows = json.loads((args.directory / "summary.json").read_text())["cases"]
    row = next(item for item in rows if item["id"] == args.case and item["viewStyle"] == args.view)
    folder = args.directory / row["directory"]
    candidate = json.loads((folder / "geometry.json").read_text())
    measured = json.loads((folder / "measured.json").read_text())
    kinds = {node["id"]: node["kind"] for node in measured["nodes"]}
    anchor = min((node for node in candidate["nodes"] if kinds[node["id"]] == "and"), key=lambda node:
                 (node["center"]["x"] - candidate["bounds"]["width"] / 2) ** 2
                 + (node["center"]["y"] - candidate["bounds"]["height"] / 2) ** 2)["id"]
    geometry_paths = [Path(row["baseline"]["directory"]) / "geometry.json", folder / "geometry.json"]
    svg_paths = [folder / "reference.svg", folder / "scene.svg"]
    labels = ["Graphviz dot", "Candidate"]
    if args.previous_directory:
        previous_rows = json.loads((args.previous_directory / "summary.json").read_text())["cases"]
        previous_row = next(item for item in previous_rows if item["id"] == args.case and item["viewStyle"] == args.view)
        previous_folder = args.previous_directory / previous_row["directory"]
        geometry_paths.insert(1, previous_folder / "geometry.json")
        svg_paths.insert(1, previous_folder / "scene.svg")
        labels = ["Graphviz dot", "Previous candidate", "Revised candidate"]
    canvas = Image.new("RGB", (700 * len(labels), 580 if args.detail_only else 1160), "white")
    draw = ImageDraw.Draw(canvas)
    for col, (svg_path, geometry_path) in enumerate(zip(svg_paths, geometry_paths)):
        for row_index, detail in enumerate((True,) if args.detail_only else (False, True)):
            x, y = col * 700, row_index * 580
            label = labels[col]
            draw.text((x + 15, y + 12), f"{args.case} / {args.view} / {label} / {'detail' if detail else 'overview'}", fill="#14263a")
            if not svg_path.exists() or not geometry_path.exists():
                draw.text((x + 15, y + 60), "No completed frozen reference (timeout)", fill="#991b1b")
                continue
            svg = svg_path.read_bytes()
            view_box = ET.fromstring(svg).attrib["viewBox"].split()
            width, height = map(float, view_box[2:])
            caption = f"bounds {width:g} x {height:g}"
            if detail:
                geometry = json.loads(geometry_path.read_text())
                node = next(node for node in geometry["nodes"] if node["id"] == anchor)
                width, height = 700, 500
                left, top = node["center"]["x"] - width / 2, node["center"]["y"] - height / 2
                svg = re.sub(rb'viewBox="[^"]*"', f'viewBox="{left} {top} {width} {height}"'.encode(), svg, count=1)
                caption = f"same node: {anchor}; 700 x 500 SVG units"
            scale = min(668 / width, 504 / height)
            png = cairosvg.svg2png(bytestring=svg, output_width=max(1, round(width * scale)),
                                  output_height=max(1, round(height * scale)), background_color="white")
            picture = Image.open(io.BytesIO(png)).convert("RGB")
            canvas.paste(picture, (x + (700 - picture.width) // 2, y + 45 + (504 - picture.height) // 2))
            draw.text((x + 15, y + 557), caption, fill="#475569")
            draw.rectangle((x, y, x + 699, y + 579), outline="#cbd5e1")
    output = args.directory / args.output
    if output.exists():
        raise FileExistsError(output)
    canvas.save(output)
    print(json.dumps({"output": str(output), "anchor": anchor, "renderer": "CairoSVG; not browser timing"}))


if __name__ == "__main__":
    main()
