"""Replay one locally staged, scoped VibeMemBench retrieval without a solver."""
from __future__ import annotations

import argparse
import json
from pathlib import Path
from time import monotonic

from memory_interface import HistorySession, MemoryScope
from memorix import MEMORY_SYSTEM, TASKS


def replay(target_file: Path, history_root: Path):
    # Stage only the solver-visible fields. Reject an unfiltered evaluator row.
    target = json.loads(target_file.read_text(encoding="utf-8-sig"))
    if set(target) != {"instance_id", "repo", "language", "base_commit", "problem_statement"}:
        raise ValueError("Expected only the five solver fields in target.json")
    task = TASKS[target["instance_id"]]
    slug = target["repo"].replace("/", "__")
    scope = MemoryScope("vmb:replay:" + task["id"], target["repo"], slug,
                        target["language"], task["id"], target["base_commit"], "")
    cutoff = int(task["id"].rsplit("-", 1)[1])
    memory = MEMORY_SYSTEM()
    start = monotonic()
    try:
        # Only use paths from the pinned manifest. Ignore unrelated trajectories.
        for number in task["eligible"]:
            session_id = task["repo"].lower().replace("/", "__") + "-" + str(number)
            path = history_root / task["language"] / task["repo"].replace("/", "__") / session_id
            path = (path / (session_id + ".traj.json")).resolve(strict=True)
            if not path.is_relative_to(history_root.resolve()):
                raise ValueError("History path escaped its root")
            history = json.loads(path.read_text(encoding="utf-8-sig"))
            session = HistorySession(session_id, history["messages"], history.get("trajectory_format"), {
                "issue_number": number, "target_issue_number": cutoff,
            })
            memory.add(session, scope=scope)
        indexed = monotonic()
        hits = memory.search(target["problem_statement"], scope=scope, top_k=5)
        return {
            "target": task["id"], "histories": len(task["eligible"]), "stored": memory.count(),
            "sources": [hit.source_session_id for hit in hits],
            "contentTokens": sum(hit.metadata["tokens"] for hit in hits),
            "buildSeconds": round(indexed - start, 3), "searchSeconds": round(monotonic() - indexed, 3),
            "solverExecuted": False,
        }
    finally:
        memory.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("target_file", type=Path)
    parser.add_argument("history_root", type=Path)
    args = parser.parse_args()
    print(json.dumps(replay(args.target_file, args.history_root), indent=2))
