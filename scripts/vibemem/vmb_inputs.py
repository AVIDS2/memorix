"""Offline VibeMemBench input verification. Never copy evaluator fields into staged targets."""
from __future__ import annotations

import argparse
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path

FIXTURES = Path(__file__).resolve().parents[2] / "tests/fixtures/vibemem"
TASKS = {task["id"]: task for task in json.loads((FIXTURES / "js-ts.json").read_text(encoding="utf-8"))}
LOCK = json.loads((FIXTURES / "inputs.json").read_text(encoding="utf-8"))
FIELDS = ("instance_id", "repo", "language", "base_commit", "problem_statement")


def canonical(row):
    return json.dumps(row, sort_keys=True, ensure_ascii=True, separators=(",", ":")).encode("ascii")


def bounded_read(path: Path, limit: int) -> bytes:
    if not path.is_file():
        raise ValueError(f"Expected a regular file for {path.name}")
    with path.open("rb") as stream:
        data = stream.read(limit + 1)
    if len(data) > limit:
        raise ValueError(f"Input too large for {path.name}")
    return data


def target_row(row, expected_id=None):
    if not isinstance(row, dict) or set(row) != set(FIELDS) or not all(isinstance(v, str) for v in row.values()):
        raise ValueError("Expected only the five solver fields in target.json")
    key = row["instance_id"]
    if (expected_id is not None and key != expected_id) or key not in TASKS:
        raise ValueError("Unexpected target ID")
    task = TASKS[key]
    if (row["repo"], row["language"], row["base_commit"]) != (task["repo"], task["language"], task["base"]):
        raise ValueError("Unexpected target revision or project")
    if sha256(canonical(row)).hexdigest() != LOCK["targets"][key]:
        raise ValueError(f"Unexpected target digest for {key}")
    return task


def history_paths(task):
    slug = task["repo"].replace("/", "__")
    # Match the upstream harness's lexical ordering of session directories.
    for num in sorted(task["eligible"], key=str):
        session = f"{slug.lower()}-{num}"
        yield num, session, Path(task["language"], slug, session, session + ".traj.json")


def history_bytes(root: Path, relative: Path):
    path = (root / relative).resolve(strict=True)
    if not path.is_relative_to(root.resolve(strict=True)):
        raise ValueError("History path escaped its root")
    return bounded_read(path, 10_000_000)


def load_history(root: Path, relative: Path):
    data = history_bytes(root, relative)
    if sha256(data).hexdigest() != LOCK["history"][relative.as_posix()]:
        raise ValueError(f"Unexpected history digest for {relative.name}")
    return json.loads(data)


def project_targets(parquet: Path, destination: Path):
    """Evaluator-side only. Read five columns, then write to a new directory."""
    import pyarrow.parquet as pq

    data = bounded_read(parquet, 2_000_000)
    if sha256(data).hexdigest() != LOCK["parquet"]:
        raise ValueError("Unexpected evaluator input digest")
    targets = {}
    for batch in pq.ParquetFile(BytesIO(data)).iter_batches(columns=list(FIELDS)):
        for row in batch.to_pylist():
            key = row["instance_id"]
            if key in TASKS:
                target_row(row)
                if key in targets:
                    raise ValueError("Duplicate target")
                targets[key] = canonical(row)
    if targets.keys() != TASKS.keys():
        raise ValueError("Incomplete target projection")
    destination.mkdir(parents=True, exist_ok=False)
    for key, body in targets.items():
        with (destination / (key + ".json")).open("xb") as stream:
            stream.write(body)


def audit(targets: Path, history: Path):
    """Report every missing or changed allowlisted input, without printing its content."""
    differences = []
    paths = {p.as_posix(): p for task in TASKS.values() for _, _, p in history_paths(task)}
    if LOCK["targets"].keys() != TASKS.keys() or LOCK["history"].keys() != paths.keys():
        raise ValueError("Input lock and task manifest disagree")
    for key in TASKS:
        try:
            target_row(json.loads(bounded_read(targets / (key + ".json"), 100_000)), key)
        except (OSError, ValueError):
            differences.append(key + ".json")
    for key, relative in sorted(paths.items()):
        try:
            if sha256(history_bytes(history, relative)).hexdigest() == LOCK["history"][key]:
                continue
        except (OSError, ValueError):
            pass
        differences.append("history/" + key)
    return {"revision": LOCK["revision"], "targets": len(TASKS), "histories": len(paths),
            "differences": differences}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="command", required=True)
    project = actions.add_parser("project")
    project.add_argument("parquet", type=Path)
    project.add_argument("destination", type=Path)
    verify = actions.add_parser("audit")
    verify.add_argument("targets", type=Path)
    verify.add_argument("history", type=Path)
    args = parser.parse_args()
    if args.command == "project":
        project_targets(args.parquet, args.destination)
    else:
        report = audit(args.targets, args.history)
        print(json.dumps(report, indent=2))
        raise SystemExit(int(bool(report["differences"])))
