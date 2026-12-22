"""AI-reviewed repair experiment. Never emit human-reviewed receipts or execute task commands."""
from __future__ import annotations

import argparse
from hashlib import sha256
import json
from pathlib import Path

from localize import load
from vmb_inputs import TASKS, bounded_read, canonical
from workspace import snapshot, workspace_manifest

ARMS = ("off", "v2.2.0", "ai-reviewed", "candidate")


def schedule(i, group):
    # The follow-up is always scored separately from the four frozen conditions.
    if not 0 <= i < len(TASKS) or group not in range(5):
        raise ValueError("Unknown assignment")
    if group == 4:
        return f"g{12 + i % 3:02}", "anchored"
    return f"g{group * 3 + i % 3:02}", ARMS[(i + group) % 4]


def selections(data):
    choices = {}
    for reviewer in "abc":
        answers = json.loads(bounded_read(data / f"review{reviewer}.json", 32_768))
        if not isinstance(answers, dict) or choices.keys() & answers.keys():
            raise ValueError("Overlapping reviewer assignments")
        choices.update(answers)
    if set(choices) != set(TASKS):
        raise ValueError("Incomplete reviews")
    return choices


def stage(data, dest, follow_up=None):
    from packets import digest, packet, automatic, load_pair
    trials = load(data / "after.json")
    pair = load_pair(data / "newpair.json")
    choices = selections(data)
    hashes = json.loads(bounded_read(data / "reviews.json", 65_536))
    if follow_up:
        replay = json.loads(bounded_read(follow_up, 2_000_000))
        if replay['failed'] or [r['target'] for r in replay['results']] != list(TASKS):
            raise ValueError("Incomplete follow-up")
        pair["candidate"] = replay
    else:
        dest.mkdir(exist_ok=False)
    ledger = []
    for i, trial in enumerate(trials):
        key = trial["id"]
        review = json.loads(bounded_read(data / "blind-review" / (key + ".json"), 1_000_000))
        if digest(review) != hashes[key] or review["target"]["problem_statement"] != trial["issue"]:
            raise ValueError("Changed review")
        auto = automatic({"id": key, "history": []}, review, pair)
        auto["ai-reviewed"] = packet(review, choices[key])
        auto["off"] = packet(review, [])
        omitted = []
        files = snapshot(data / "sources" / (key + ".git") / "objects", TASKS[key]["base"],
                         omitted_gitlinks=omitted)
        if workspace_manifest(TASKS[key]["base"], files) != trial["snapshot"]:
            raise ValueError("Changed source tree")
        for group in ([4] if follow_up else range(4)):
            batch, arm = schedule(i, group)
            folder = dest / batch / str(i)
            root = folder / "src"
            root.mkdir(parents=True)
            for name, _, body in files:
                path = root / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(body)
            body, tokens, _ = auto["candidate" if follow_up else arm]
            (folder / "task.json").write_bytes(body)
            ledger.append(dict(id=key, batch=batch, index=i, arm=arm, tokens=tokens, omitted=omitted,
                               source=trial["snapshot"]["digest"], input=sha256(body).hexdigest()))
    with (dest / ("follow-up.json" if follow_up else "ledger.json")).open("xb") as out:
        out.write(canonical(ledger))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("data", type=Path)
    parser.add_argument("destination", type=Path)
    parser.add_argument("--follow-up", type=Path)
    args = parser.parse_args()
    stage(args.data, args.destination, args.follow_up)
