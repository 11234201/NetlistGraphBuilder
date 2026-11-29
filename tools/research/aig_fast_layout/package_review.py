"""Package small review files/SVGs; leave raw geometry and measurement on server."""
import argparse
import hashlib
import html
import json
from pathlib import Path
import shutil
import tarfile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", type=Path)
    args = parser.parse_args()
    args.destination.mkdir()  # Never overwrite a previous review archive.
    for name in ["summary.json", "manifest.json", "gallery.html"]:
        shutil.copy2(args.source / name, args.destination / name)
    summary = json.loads((args.source / "summary.json").read_text())
    articles = []
    for row in summary["cases"]:
        source = args.source / row["directory"]
        target = args.destination / row["directory"]
        target.mkdir()
        for name in ["scene.svg", "reference.svg", "outcome.json", "failure.jsonl"]:
            path = source / name
            if path.is_file():
                shutil.copy2(path, target / name)
        quality = row.get("quality") or {}
        reference = row.get("baseline") or {}
        directory = html.escape(row["directory"], quote=True)
        images = []
        for label, name in [("Graphviz dot", "reference.svg"), ("Candidate", "scene.svg")]:
            images.append(f'<article><h3>{label}</h3><a href="{directory}/{name}"><img src="{directory}/{name}" alt="{label}"></a></article>'
                          if (target / name).exists() else f'<article><h3>{label}</h3><p>No completed geometry</p></article>')
        screening = row.get("screening") or {}
        text = (f'compute={row["status"]}; screening={screening.get("status", "unavailable")}; '
                f'crossings candidate/reference={quality.get("crossingCount")}/{(reference.get("quality") or {}).get("crossingCount")}; '
                f'node collisions={quality.get("curveNodeCollisionCount")}; '
                f'evaluation incomplete={quality.get("incomplete", True)}')
        articles.append(f'<section><h2>{html.escape(row["id"])} / {row["viewStyle"]}</h2><p>{html.escape(text)}</p>'
                        f'<p>{html.escape(", ".join(screening.get("reasons", [])))}</p><main>{"".join(images)}</main>'
                        f'<p><a href="{directory}/outcome.json">Full metrics</a> · <a href="{directory}/failure.jsonl">Errors / warnings</a></p></section>')
    (args.destination / "gallery.html").write_text(
        '<!doctype html><meta charset="utf-8"><title>AIG candidate / dot review</title>'
        '<style>body{font:15px Arial;margin:24px;background:#eef2f6;color:#14263a}section{margin:30px 0}main{display:grid;grid-template-columns:1fr 1fr;gap:12px}article{background:white;padding:12px}img{width:100%;height:500px;object-fit:contain}</style>'
        '<h1>AIG candidate / Graphviz dot</h1><p>Candidate starts from measured input; timings exclude font measurement. '
        'Screening success still requires visual review. Incomplete evaluation is not zero violations. Open full SVGs to zoom.</p>'
        + ''.join(articles))
    license_path = Path(__file__).resolve().parents[3] / "tests/fixtures/aig/epfl/LICENSE"
    shutil.copy2(license_path, args.destination / "EPFL_LICENSE")
    (args.destination / "README.txt").write_text(
        "Open gallery.html offline. Left: frozen Graphviz reference; right: research candidate.\n"
        "Candidate timings exclude font measurement. These results do not constitute visual acceptance.\n"
        "Raw geometry, measured inputs, original logs and source snapshots remain on the research server.\n"
        "Manifest absolute paths describe provenance; they are not required to view the SVG gallery.\n")
    hashes = {str(path.relative_to(args.destination)): hashlib.sha256(path.read_bytes()).hexdigest()
              for path in sorted(args.destination.rglob("*")) if path.is_file()}
    (args.destination / "review.sha256.json").write_text(json.dumps(hashes, indent=2))
    archive = args.destination.with_suffix(".tar.gz")
    if archive.exists():
        raise FileExistsError(archive)
    with tarfile.open(archive, "w:gz") as tar:
        tar.add(args.destination, arcname=args.destination.name)
    print(json.dumps({"archive": str(archive), "bytes": archive.stat().st_size,
                      "sha256": hashlib.sha256(archive.read_bytes()).hexdigest()}))


if __name__ == "__main__":
    main()
