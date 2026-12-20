"""Prepare blind reviews and frozen solver inputs. Never execute a benchmark task."""
from __future__ import annotations

import argparse
from hashlib import file_digest, sha256
import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

from compare import ROOT, hash_file
from memorix import _summarize
from replay import histories
from vmb_inputs import LOCK, TASKS, bounded_read, canonical, target_row
from workspace import snapshot, write_seed


def digest(value):
    return sha256(canonical(value)).hexdigest()


def load_pair(path):
    pair = json.loads(bounded_read(path, 2_000_000))
    if pair["lock"] != hash_file(ROOT / "package-lock.json"):
        raise ValueError("Different dependency lock")
    for name in ("bridge.mjs", "memorix.py", "vmb_inputs.py", "replay.py"):
        if pair["adapter"][name] != hash_file(Path(__file__).with_name(name)):
            raise ValueError("Different replay adapter")
    return pair


def prepare(targets, history, key, pair=None):
    target = json.loads(bounded_read(targets / (key + ".json"), 100_000))
    task = target_row(target, key)
    entries = [[s.session_id, _summarize(s)] for s in histories(task, history)]
    if any(not summary for _, summary in entries):
        raise ValueError("Incomplete history summary")
    # Keep raw issue text in the pipe. Only review the same redacted representation
    # that the adapter delivers. A blind review never loads an experiment report.
    with TemporaryDirectory(prefix="vmb-review-") as tmp:
        env = {k: os.environ[k] for k in ("PATH", "SYSTEMROOT", "WINDIR", "PATHEXT") if k in os.environ}
        env.update(HOME=tmp, USERPROFILE=tmp, TEMP=tmp, TMP=tmp, TMPDIR=tmp, MEMORIX_EMBEDDING="off")
        proc = subprocess.run(["node", str(Path(__file__).resolve().with_name("review.mjs"))],
                              cwd=tmp, env=env, timeout=90, capture_output=True,
                              input=canonical({"id": key, "entries": entries, "pair": pair}))
    if proc.returncode:
        raise ValueError("Review preparation or replay verification failed")
    data = json.loads(proc.stdout)
    plan = data["task"]
    if [item["source"] for item in data["summaries"]] != [p.split("/")[-2] for p in plan["history"]]:
        raise ValueError("Review order differs from the history plan")
    return plan, {"revision": LOCK["revision"], "target": target, "summaries": data["summaries"]}


def packet(review, sources):
    available = {item["source"]: item for item in review["summaries"]}
    if (not isinstance(sources, list) or len(sources) > 5
            or any(not isinstance(s, str) or s not in available for s in sources)
            or len(sources) != len(set(sources))):
        raise ValueError("Expected up to five distinct earlier sources")
    tokens = sum(available[s]["tokens"] for s in sources)
    if tokens > 600:
        raise ValueError("Delivery exceeds 600 tokens")
    contents = [[s, available[s]["content"]] for s in sources]
    body = dict(review["target"])
    if contents:
        body["memory"] = "".join(content + "\n\n" for _, content in contents)
    return canonical(body), tokens, digest(contents)


def automatic(plan, review, pair):
    result = {}
    for arm, build in (("v2.2.0", "baseline"), ("candidate", "candidate")):
        row = next(r for r in pair[build]["results"] if r["target"] == plan["id"])
        body, tokens, content = packet(review, row["sources"])
        if (tokens, content) != (row["contentTokens"], row["contentDigest"]):
            raise ValueError(f"Cannot reproduce {arm} delivery for {plan['id']}")
        result[arm] = (body, tokens, plan["history"])
    return result


def stage(destination, plan, review, pair, selection, objects=None):
    if (not isinstance(selection, dict) or set(selection) != {"reviewDigest", "sources"}
            or selection["reviewDigest"] != digest(review)):
        raise ValueError("Selection must match the blind review and contain only source IDs")
    sources = selection["sources"]
    reviewed, tokens, _ = packet(review, sources)
    paths = {p.split("/")[-2]: p for p in plan["history"]}
    inputs = automatic(plan, review, pair)
    inputs["reviewed"] = (reviewed, tokens, [paths[s] for s in sources])
    inputs["off"] = (canonical(review["target"]), 0, [])
    receipt = {"id": plan["id"], "revision": LOCK["revision"], "solverExecuted": False,
               "candidateCommit": pair["candidate"]["commit"], "pairDigest": digest(pair),
               "reviewDigest": digest(review), "selectionDigest": digest(selection), "deliveries": []}
    files = snapshot(objects, plan["base"]) if objects is not None else None
    if files:
        receipt["workspace"] = {"base": plan["base"], "files": len(files),
            "digest": digest([[name, mode, sha256(data).hexdigest()] for name, mode, data in files])}
    # The private receipt is written last. A partial directory cannot be scored or reused.
    folder = destination / plan["id"]
    folder.mkdir(parents=True, exist_ok=False, mode=0o700)
    for arm in plan["order"]:
        body, tokens, history = inputs[arm]
        with (folder / (arm + ".json")).open("xb") as stream:
            stream.write(body)
        delivery = {"arm": arm, "history": history, "memoryTokens": tokens,
                    "inputDigest": sha256(body).hexdigest()}
        if files:
            (folder / arm).mkdir(mode=0o700)
            delivery["seedDigest"] = write_seed(folder / arm / "input.tar", files, body)
        receipt["deliveries"].append(delivery)
    with (folder / "receipt.json").open("xb") as stream:
        stream.write(canonical(receipt))
    return receipt


def verify(destination, plan, review, pair, selection, objects=None):
    """Reconstruct from independent evaluator inputs. Never trust a file and its adjacent receipt alone."""
    with TemporaryDirectory(prefix="vmb-verify-") as tmp:
        expected = stage(Path(tmp), plan, review, pair, selection, objects)
    folder = destination / plan["id"]
    if bounded_read(folder / "receipt.json", 2_000_000) != canonical(expected):
        raise ValueError("Staged receipt differs from reconstructed evidence")
    for delivery in expected["deliveries"]:
        arm = delivery["arm"]
        if sha256(bounded_read(folder / (arm + ".json"), 200_000)).hexdigest() != delivery["inputDigest"]:
            raise ValueError("Staged input differs from reconstructed evidence")
        if "seedDigest" in delivery:
            with (folder / arm / "input.tar").open("rb") as stream:
                if file_digest(stream, "sha256").hexdigest() != delivery["seedDigest"]:
                    raise ValueError("Workspace differs from the pinned tree and input")
    return expected


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("targets", type=Path)
    parser.add_argument("history", type=Path)
    commands = parser.add_subparsers(dest="action", required=True)
    check = commands.add_parser("check")
    check.add_argument("pair", type=Path)
    blind = commands.add_parser("review")
    blind.add_argument("id", choices=TASKS)
    blind.add_argument("output", type=Path)
    write = commands.add_parser("stage")
    write.add_argument("id", choices=TASKS)
    write.add_argument("pair", type=Path)
    write.add_argument("selection", type=Path)
    write.add_argument("destination", type=Path)
    write.add_argument("--objects", type=Path, help="Local Git objects directory for a solver workspace seed")
    write.add_argument("--verify", action="store_true", help="Rebuild privately and verify an existing staging directory")
    args = parser.parse_args()
    if args.action == "review":
        _, review = prepare(args.targets, args.history, args.id)
        with args.output.open("xb") as stream:
            stream.write(canonical(review))
        print(json.dumps({"reviewDigest": digest(review), "solverExecuted": False}))
    elif args.action == "stage":
        pair = load_pair(args.pair)
        plan, review = prepare(args.targets, args.history, args.id, pair)
        selection = json.loads(bounded_read(args.selection, 4096))
        operation = verify if args.verify else stage
        print(json.dumps(operation(args.destination, plan, review, pair, selection, args.objects)))
    else:
        pair = load_pair(args.pair)
        checked = []
        for key in TASKS:
            plan, review = prepare(args.targets, args.history, key, pair)
            inputs = automatic(plan, review, pair)
            checked.append([key, digest(review), [sha256(body).hexdigest() for body, _, _ in inputs.values()]])
        print(json.dumps({"targets": len(checked), "automaticPackets": len(checked) * 2,
                          "deliveryDigest": digest(checked), "solverExecuted": False}))
