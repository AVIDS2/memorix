"""Fetch only the pinned public evaluation data. No remote code or video downloads."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import json
from pathlib import Path
from time import sleep
from urllib.request import urlopen

REV = "5257a49ad6cbc1da9aa8398b34fc6310080c8fda"
URL = "https://huggingface.co/datasets/palontologist/found34-unibot-live-flights/resolve/" + REV
MANIFEST = "e02c93c606b11ccfc04503bb0622c3e8794d8565527c25b0b0a1c09ce68d1309"


def download(rel):
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    for attempt in range(3):
        try:
            with urlopen(URL + "/" + rel, timeout=45) as response:
                data = response.read(16 * 1024 * 1024 + 1)
            if not data or len(data) > 16 * 1024 * 1024:
                raise ValueError("Unexpected file size: " + rel)
            if rel == "episodes_manifest.json" and sha256(data).hexdigest() != MANIFEST:
                raise ValueError("Unexpected manifest")
            break
        except OSError:
            if attempt == 2:
                raise
            sleep(2 ** attempt)
    if path.exists() and path.read_bytes() == data:
        return
    with path.open("xb") as f:
        f.write(data)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path, help="Dedicated data directory")
    parser.add_argument("--mcap", action="store_true", help="Also fetch MCAP with embedded images")
    args = parser.parse_args()
    root = args.destination.resolve()
    download("episodes_manifest.json")
    download("README.md")
    entries = json.loads((root / "episodes_manifest.json").read_bytes())["episodes"]
    files = ["flight.jsonl", "episode.mcap"] if args.mcap else ["flight.jsonl"]
    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(download, ("episodes/" + e["episode_id"] + "/" + name
                                 for e in entries for name in files)))
    print(f"George Karani / found 34 · CC BY 4.0 · {len(entries)} recordings · {REV}")
