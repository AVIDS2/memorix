"""Acceptance on the pinned public files, using a disposable, real Memorix database."""
import argparse
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

CLIENT = Path(__file__).resolve().parents[2] / "clients" / "robot_replay"
sys.path.insert(0, str(CLIENT))
from recordings import TASK, file_in, manifest

CHECK = unittest.TestCase()
SOURCE = "20261222T031119Z-ep0002"
NOTE = "Check the yellow block against the last unoccluded frame and gripper readings."


def split_recordings(root, scratch):
    """Two disjoint inputs from a single public collection, split after the reviewed case."""
    records = manifest(root)
    for name in ("early", "later"):
        part = scratch / name
        items = [e for e in records if (e["episode_id"] <= SOURCE) == (name == "early")]
        for item in items:
            episode = item["episode_id"]
            target = part / "episodes" / episode
            target.mkdir(parents=True)
            for file in ("flight.jsonl", "episode.mcap"):
                shutil.copyfile(file_in(root, Path("episodes") / episode / file), target / file)
        (part / "episodes_manifest.json").write_text(json.dumps(dict(task=TASK, episodes=items)))
    return scratch / "early", scratch / "later"


def verify(root, scratch):
    def replay(*extra, source="both", profile="found34-v1", device="g1", environment="unibot", dataset=root):
        expect = ["--expect", str(CLIENT / "found34.expected.json")] if dataset == root else []
        command = [sys.executable, "-B", str(CLIENT / "replay.py"), str(dataset),
                   "--source", source, *expect,
                   "--memory", str(scratch / "memory"), "--device", device, "--environment", environment,
                   "--profile", profile, *extra]
        result = subprocess.run(command, check=True, capture_output=True, encoding="utf8", timeout=120)
        return json.loads(result.stdout)

    first = replay("--review", SOURCE, "--note", NOTE)
    CHECK.assertEqual(first["memory"]["inserted"], 31)
    report = replay(source="mcap")
    CHECK.assertEqual(report["memory"]["inserted"], 0)
    CHECK.assertEqual(report["episodes"], first["episodes"])
    CHECK.assertEqual(report["stats"], {
        "episodes": 31, "steps": 1835, "frames": 916,
        "findings": {"score-without-contact": 1, "reported-complete": 2,
                     "unfinished": 6, "short-probe": 22},
        "priorCases": 4, "reviewedHints": 4,
    })
    for case in report["episodes"]:
        s = case["summary"]
        if "review" in case["memory"]:
            CHECK.assertEqual(s["pending"], ["yellow_leftmost"])
            CHECK.assertEqual(case["memory"]["review"]["note"], NOTE)
            CHECK.assertGreater(s["episode"], SOURCE)
    # Hold all recording bytes constant. Vary only the scope, then reopen the
    # original scope to distinguish isolation from accidental deletion.
    for change in ({"device": "g1-backup"}, {"environment": "second-station"}, {"profile": "other"}):
        separate = replay(**change)
        CHECK.assertEqual(separate["memory"]["inserted"], len(report["episodes"]), change)
        CHECK.assertEqual(separate["stats"]["reviewedHints"], 0, change)
    restored = replay()
    CHECK.assertEqual(restored["memory"]["inserted"], 0)
    CHECK.assertEqual(restored["episodes"], report["episodes"])
    CHECK.assertEqual(replay(source="jsonl")["stats"]["reviewedHints"], 0)
    CHECK.assertEqual(replay("--retire", SOURCE)["stats"]["reviewedHints"], 0)
    CHECK.assertEqual(replay()["stats"]["reviewedHints"], 0)
    early, later = split_recordings(root, scratch)

    def batch(dataset, *extra):
        return replay(*extra, profile="split", dataset=dataset)

    CHECK.assertEqual(batch(early, "--review", SOURCE, "--note", NOTE)["memory"]["inserted"], 3)
    archive = ("--history", str(early))
    new = batch(later, *archive)
    CHECK.assertEqual(new["memory"]["inserted"], 28)
    CHECK.assertEqual(new["stats"]["episodes"], 28)
    CHECK.assertEqual(new["stats"]["reviewedHints"], 4)

    def hints(data):
        return {e["summary"]["episode"]: e["memory"]["review"]["episode"]
                for e in data["episodes"] if "review" in e["memory"]}
    CHECK.assertEqual(hints(new), hints(report))
    CHECK.assertEqual(batch(later)["stats"]["reviewedHints"], 0)
    batch(early, "--retire", SOURCE)
    CHECK.assertEqual(batch(later, *archive)["stats"]["reviewedHints"], 0)
    print("Two batches, 3 + 28 recordings. Verified 4 hints, 0 without archive, 0 after withdrawal.")
    return report["stats"]


def check_projection(root, scratch):
    import pyarrow as pa
    import pyarrow.parquet as pq
    from recordings import check_parquet

    path = root / "episodes" / SOURCE / "flight.jsonl"
    _, *rows = [json.loads(line) for line in path.read_text(encoding="utf8").splitlines()]
    projected = [{"episode_index": 1, "frame_index": r["t"], "timestamp": float(r["t"]),
                  "observation.state": r["s16"], "action": r["a0"], "observation.brain_phase": [r["ph"]]}
                 for r in rows]
    file = scratch / "projection.parquet"
    pq.write_table(pa.Table.from_pylist(projected), file)
    CHECK.assertEqual(check_parquet(file, 1, rows), len(rows))
    projected[2]["action"] = [999] * 16
    pq.write_table(pa.Table.from_pylist(projected), file)
    with CHECK.assertRaisesRegex(ValueError, "Parquet action at 2"):
        check_parquet(file, 1, rows)
    print(f"Verified {len(rows)} projected rows and rejected a changed action")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("--parquet", action="store_true")
    args = parser.parse_args()
    try:
        with tempfile.TemporaryDirectory(prefix="memorix-robot-") as tmp:
            print(verify(args.root, Path(tmp)))
            if args.parquet:
                check_projection(args.root, Path(tmp))
    except subprocess.CalledProcessError as exc:
        sys.exit(exc.stderr)
