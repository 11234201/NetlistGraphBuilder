"""Package small, reviewable SVG references; leave large raw geometry remote."""
import argparse
import hashlib
import html
import json
from pathlib import Path
import shutil


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("captures", type=Path, nargs="+")
    args = parser.parse_args()
    if len({path.name for path in args.captures}) != len(args.captures):
        raise ValueError("Capture directory names must be unique")
    args.output.mkdir(parents=True, exist_ok=False)
    cards = []
    for source in args.captures:
        source = source.resolve()
        target = args.output / source.name
        target.mkdir()
        summary = json.loads((source / "summary.json").read_text())
        manifest = json.loads((source / "manifest.json").read_text())
        corpus_path = manifest.get("options", {}).get("corpus")
        if corpus_path and (Path(corpus_path).parent / "LICENSE").is_file():
            shutil.copy2(Path(corpus_path).parent / "LICENSE", target / "SOURCE-LICENSE")
        for name in ("manifest.json", "summary.json", "failure.jsonl", "artifacts.sha256.json"):
            shutil.copy2(source / name, target / name)
        for row in summary["cases"]:
            directory = row["directory"]
            if Path(directory).name != directory:
                raise ValueError("Unsafe case directory")
            case_target = target / directory
            case_target.mkdir()
            for name in ("scene.svg", "outcome.json", "failure.jsonl"):
                original = source / directory / name
                if original.exists():
                    shutil.copy2(original, case_target / name)
            prefix = html.escape(f"{source.name}/{directory}", quote=True)
            title = html.escape(f'{row["id"]} / {"Logic View" if row["viewStyle"] == "abc" else "Standard"}')
            status = html.escape(row["status"])
            if row["status"] == "completed":
                image = f'<a href="{prefix}/scene.svg"><img src="{prefix}/scene.svg" alt="{title}"></a>'
                quality, timings = row["quality"], row["timingsMs"]
                detail = f'{quality["nodes"]} nodes / {quality["edges"]} edges; warm median {timings["engineWarm"]["median"]:.2f} ms'
            else:
                image = '<div class="failed">No completed reference image</div>'
                detail = html.escape(row.get("error", {}).get("message", "See failure log"))
            cards.append(f'<article><h2>{title}</h2><p>{status}: {detail}</p>{image}<p><a href="{prefix}/outcome.json">Metrics / outcome</a> · <a href="{prefix}/failure.jsonl">Failure log</a></p></article>')
    page = '''<!doctype html><html lang="en"><meta charset="utf-8"><title>AIG dot visual baseline</title>
<style>body{font:15px Arial,sans-serif;background:#eef2f6;color:#132b42;margin:24px}main{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:20px}article{background:white;border:1px solid #ccd6df;border-radius:8px;padding:16px}h2{font-size:18px}img{width:100%;height:520px;object-fit:contain}.failed{height:520px;display:grid;place-items:center;color:#992c2c;background:#fff5f5}a{color:#1264a3}p{line-height:1.5}</style>
<h1>AIG Graphviz dot visual baseline · 2026-11-29</h1><p>Fixed production Graphviz 16.1.0 / Viz.js 3.31.0. Click each SVG to inspect at full scale. Candidate layouts may use different coordinates and paths, but must preserve visual style and quality. Whole-graph timeouts remain visible. Timings include render + JSON decoding, with three warm samples. These thumbnails do not prove curve obstacle clearance.</p><main>'''
    (args.output / "gallery.html").write_text(page + "".join(cards) + "</main></html>\n", encoding="utf8")
    files = {str(path.relative_to(args.output)): hashlib.sha256(path.read_bytes()).hexdigest()
             for path in sorted(args.output.rglob("*")) if path.is_file()}
    (args.output / "review.sha256.json").write_text(json.dumps(files, indent=2) + "\n", encoding="utf8")
    size = sum(path.stat().st_size for path in args.output.rglob("*") if path.is_file())
    print(json.dumps({"output": str(args.output), "cases": len(cards), "bytes": size}))


if __name__ == "__main__":
    main()
