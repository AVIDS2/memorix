"""Replay one target or the full locked VibeMemBench JS/TS retrieval cohort offline."""
from __future__ import annotations

import argparse
from hashlib import sha256
import json
from pathlib import Path
from subprocess import SubprocessError
from time import monotonic

from memory_interface import HistorySession, MemoryScope
from memorix import MEMORY_SYSTEM
from vmb_inputs import LOCK, TASKS, bounded_read, canonical, history_paths, load_history, target_row


def histories(task, root):
    cutoff = int(task["id"].rsplit("-", 1)[1])
    for number, session_id, path in history_paths(task):
        history = load_history(root, path)
        yield HistorySession(session_id, history["messages"], history.get("trajectory_format"), {
            "issue_number": number, "target_issue_number": cutoff,
        })


def replay(target_file: Path, history_root: Path, expected_id=None):
    target = json.loads(bounded_read(target_file, 100_000))
    task = target_row(target, expected_id)
    slug = task["repo"].replace("/", "__")
    scope = MemoryScope("vmb:replay:" + task["id"], task["repo"], slug,
                        task["language"], task["id"], task["base"], "")
    memory = MEMORY_SYSTEM()
    start = monotonic()
    try:
        memory.add_many(histories(task, history_root), scope=scope)
        indexed = monotonic()
        hits = memory.search(target["problem_statement"], scope=scope, top_k=5)
        sources = [hit.source_session_id for hit in hits]
        tokens = sum(hit.metadata["tokens"] for hit in hits)
        if tokens > 600 or len(hits) > 5 or len(set(sources)) != len(sources):
            raise ValueError("Duplicate source or delivery budget exceeded")
        return {
            "target": task["id"], "histories": len(task["eligible"]), "stored": memory.count(),
            "sources": sources, "contentTokens": tokens,
            "contentDigest": sha256(canonical([[hit.source_session_id, hit.content] for hit in hits])).hexdigest(),
            "buildSeconds": round(indexed - start, 3), "searchSeconds": round(monotonic() - indexed, 3),
            "revision": LOCK["revision"], "solverExecuted": False,
        }
    finally:
        memory.close()


def cohort(targets: Path, history_root: Path):
    results = []
    for key in TASKS:
        try:
            results.append(replay(targets / (key + ".json"), history_root, key))
        except (ValueError, KeyError, OSError, RuntimeError, SubprocessError) as exc:
            # Never copy trajectory text, paths or subprocess logs to a public report.
            results.append({"target": key, "error": type(exc).__name__, "solverExecuted": False})
    return {"revision": LOCK["revision"], "solverExecuted": False, "results": results,
            "failed": sum("error" in row for row in results)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cohort", action="store_true", help="Read <id>.json files from a target directory")
    parser.add_argument("target", type=Path)
    parser.add_argument("history_root", type=Path)
    args = parser.parse_args()
    report = (cohort if args.cohort else replay)(args.target, args.history_root)
    print(json.dumps(report, indent=2))
    raise SystemExit(int(bool(report.get("failed"))))
