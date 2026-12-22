"""Offline file localization, separate from the four-arm issue-solving experiment."""
from __future__ import annotations

import argparse
from collections import Counter
from hashlib import sha256
import json
import math
from pathlib import Path
import random
import re

from vmb_inputs import LOCK, TASKS, canonical, bounded_read, target_row
from workspace import snapshot, workspace_manifest

ARMS = ("off", "v2.2.0", "recent", "candidate")
SOURCE = re.compile(r"\.[cm]?[jt]sx?$", re.I)
EXCLUDE = re.compile(r"(^|/)(?:__tests__|__fixtures__|tests?|specs?|fixtures?|dist|coverage|node_modules|vendor|examples?)(/|$)|\.(?:test|spec|min|d)\.", re.I)


def source(name):
    return bool(SOURCE.search(name) and not EXCLUDE.search(name))


def words(text):
    split = re.sub(r"([a-z])([A-Z])", r"\1 \2", text)
    return re.findall(r"[a-z][a-z0-9]{2,}", split.lower())


def index(files, query):
    """Score eligible blobs by query-only BM25. Never execute the code."""
    terms = set(words(query))
    docs, freq = {}, Counter()
    for name, _, data in files:
        if not source(name):
            continue
        tokens = words((name + " ") * 4 + data[:256_000].decode("utf-8", "replace"))
        counts = Counter(t for t in tokens if t in terms)
        docs[name] = (len(tokens), counts)
        freq.update(counts.keys())
    n = len(docs)
    if not n:
        raise ValueError("No candidate source files")
    average = max(1, sum(length for length, _ in docs.values()) / n)
    return {name: sum(math.log((n + 1) / (freq[t] + 0.5)) * tf * 2.2 /
                      (tf + 1.2 * (0.25 + 0.75 * length / average)) for t, tf in counts.items())
            for name, (length, counts) in docs.items()}


def recent(review):
    selected, budget = [], 600
    for entry in sorted(review["summaries"], key=lambda e: int(e["source"].rsplit("-", 1)[1]), reverse=True):
        if entry["tokens"] <= budget and len(selected) < 5:
            selected.append(entry["source"])
            budget -= entry["tokens"]
    return selected


def rank(scores, memory):
    # A fixed, weak prior. Paths only, no extra source files or target information.
    prior = Counter()
    for line in memory.splitlines():
        if line.startswith("Files in submitted diff: "):
            prior.update(set(line.split(": ", 1)[1].split(", ")))
    weight = max(scores.values(), default=0) * 0.25
    return sorted(scores, key=lambda name: (-(scores[name] + weight * min(2, prior[name])), name))[:5]


def prepare_all(args):
    from packets import automatic, load_pair, packet, prepare
    pair = load_pair(args.pair)
    trials = []
    for key, task in TASKS.items():
        plan, review = prepare(args.targets, args.history, key, pair)
        deliveries = automatic(plan, review, pair)
        for arm, ids in (("off", []), ("recent", recent(review))):
            deliveries[arm] = packet(review, ids)
        missing = []
        files = snapshot(args.sources / (key + ".git") / "objects", task["base"], omitted_gitlinks=missing)
        statement = review["target"]["problem_statement"]
        scores = index(files, statement)
        arms = {}
        for arm in ARMS:
            body, tokens, _ = deliveries[arm]
            memory = json.loads(body).get("memory", "")
            arms[arm] = {"memory": memory, "tokens": tokens, "rank": rank(scores, memory)}
        trials.append({"id": key, "issue": statement, "files": sorted(scores), "arms": arms,
                       "snapshot": workspace_manifest(task["base"], files), "omittedGitlinks": missing})
    with args.output.open("xb") as out:
        out.write(canonical({"pair": sha256(args.pair.read_bytes()).hexdigest(),
                             "revision": LOCK["revision"], "trials": trials}))


def load(path):
    data = json.loads(bounded_read(path, 20_000_000))
    if data["revision"] != LOCK["revision"] or [t["id"] for t in data["trials"]] != list(TASKS):
        raise ValueError("Incomplete or reordered cohort")
    for trial in data["trials"]:
        key = trial["id"]
        task = TASKS[key]
        target_row({"instance_id": key, "base_commit": task["base"], "repo": task["repo"],
                    "language": task["language"], "problem_statement": trial["issue"]}, key)
        if (trial["snapshot"]["base"] != task["base"] or trial["arms"]["off"]["memory"]
                or trial["arms"]["off"]["tokens"] != 0 or not trial["files"]
                or trial["files"] != sorted(set(trial["files"]))):
            raise ValueError("Invalid workspace or off condition")
    return data["trials"]


def paired(rows, reference, k):
    """Paired hit difference, resampling whole repositories, including both Ember tasks."""
    groups = {}
    for row in rows:
        rank = row["rank"]
        delta = int((rank["candidate"] or 6) <= k) - int((rank[reference] or 6) <= k)
        groups.setdefault(TASKS[row["id"]]["repo"], []).append(delta)
    rng = random.Random(20261222)
    blocks = list(groups.values())
    differences = []
    for _ in range(10_000):
        sample = [value for block in rng.choices(blocks, k=len(blocks)) for value in block]
        differences.append(sum(sample) / len(sample))
    differences.sort()
    values = [x for block in blocks for x in block]
    return {"wins": values.count(1), "losses": values.count(-1), "ties": values.count(0),
            "delta": round(sum(values) / len(values), 4),
            "interval": [round(differences[i], 4) for i in (249, 9749)]}


def grade(trials, parquet, predictions=None):
    """Evaluator only. Open gold after sealing all predictions. Never return patch text."""
    import pyarrow.parquet as pq
    data = bounded_read(parquet, 50_000_000)
    if sha256(data).hexdigest() != LOCK["parquet"]:
        raise ValueError("Wrong evaluator table")
    from io import BytesIO
    table = pq.read_table(BytesIO(data), columns=["instance_id", "patch"])
    gold = {row["instance_id"]: set(re.findall(r"^diff --git a/(.+?) b/", row["patch"], re.M))
            for row in table.to_pylist()}
    rows = []
    for i, trial in enumerate(trials):
        key = trial["id"]
        if not gold.get(key):
            raise ValueError("Missing patch headers for " + key)
        eligible = gold[key].intersection(trial["files"])
        ranks = {}
        for arm in ARMS:
            chosen = predictions[key][arm] if predictions is not None else trial["arms"][arm]["rank"]
            if len(chosen) > 5 or len(set(chosen)) != len(chosen) or not set(chosen) <= set(trial["files"]):
                raise ValueError("Invalid prediction")
            ranks[arm] = next((j for j, name in enumerate(chosen, 1) if name in eligible), None)
        rows.append({"id": key, "eligible": len(eligible), "rank": ranks,
                     "tokens": {a: trial["arms"][a]["tokens"] for a in ARMS}})
    metrics = {}
    for arm in ARMS:
        ranks = [r["rank"][arm] for r in rows]
        metrics[arm] = {**{"hit@" + str(k): sum(v is not None and v <= k for v in ranks) for k in (1, 3, 5)},
                        "mrr@5": round(sum(1/v for v in ranks if v) / len(rows), 4),
                        "memoryTokens": sum(r["tokens"][arm] for r in rows)}
    return {"metric": "file-localization", "solverExecuted": False, "issueTestsExecuted": False,
            "ranker": "external" if predictions is not None else "lexical",
            "comparisons": {a: {str(k): paired(rows, a, k) for k in (1, 3, 5)} for a in ARMS[:-1]},
            "tasks": len(rows), "eligible": sum(bool(r["eligible"]) for r in rows),
            "metrics": metrics, "rows": rows}


def dispatch(trials, destination):
    """Rotate arms across readers. One view per target per reader. No answers or ranks."""
    destination.mkdir(exist_ok=False)
    for reader in range(len(ARMS)):
        cases = []
        for i, trial in enumerate(trials):
            arm = ARMS[(i + reader) % len(ARMS)]
            cases.append({"case": i, "issue": trial["issue"], "paths": trial["files"],
                          "context": trial["arms"][arm]["memory"]})
        with (destination / f"{reader}.txt").open("x", encoding="utf-8") as f:
            for case in cases:
                paths = case["paths"]
                print("Case", case["case"], json.dumps(case["issue"], ensure_ascii=False),
                      json.dumps(case["context"], ensure_ascii=False), "choose", min(5, len(paths)),
                      "of", len(paths), "; ".join(f"{n}={path}" for n, path in enumerate(paths)), file=f)


def collect(trials, folder):
    return decode(trials, [json.loads(bounded_read(folder / f"{i}.json", 200_000)) for i in range(len(ARMS))])


def decode(trials, batches):
    if len(batches) != len(ARMS):
        raise ValueError("Missing batch")
    answers = {t["id"]: {} for t in trials}
    for reader, rows in enumerate(batches):
        if not isinstance(rows, list) or len(rows) != len(trials):
            raise ValueError("Incomplete batch")
        copied = True
        for i, trial in enumerate(trials):
            indices, files = rows[i], trial["files"]
            if (not isinstance(indices, list) or len(indices) != min(5, len(files))
                    or any(type(n) is not int or not 0 <= n < len(files) for n in indices)
                    or len(set(indices)) != len(indices)):
                raise ValueError(f"Invalid selection in batch {reader}, case {i}")
            copied &= indices == list(range(len(indices)))
            answers[trial["id"]][ARMS[(i + reader) % len(ARMS)]] = [files[n] for n in indices]
        if copied:
            raise ValueError("Every answer copied the first entries")
    return answers


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    prep = commands.add_parser("prepare")
    for field in ("targets", "history", "sources", "pair", "output"):
        prep.add_argument(field, type=Path)
    blind = commands.add_parser("dispatch")
    blind.add_argument("input", type=Path)
    blind.add_argument("directory", type=Path)
    score = commands.add_parser("score")
    score.add_argument("input", type=Path)
    score.add_argument("parquet", type=Path)
    score.add_argument("--answers", type=Path)
    check = commands.add_parser("verify-pilot")
    check.add_argument("input", type=Path)
    check.add_argument("parquet", type=Path)
    args = parser.parse_args()
    if args.action == "prepare":
        prepare_all(args)
    elif args.action == "dispatch":
        dispatch(load(args.input), args.directory)
    elif args.action == "verify-pilot":
        from vmb_inputs import FIXTURES
        pilot = json.loads(bounded_read(FIXTURES / "localization-pilot.json", 1_000_000))
        trials = load(args.input)
        if (sha256(canonical(trials)).hexdigest() != pilot["trialDigest"]
                or {t["id"]: t["snapshot"]["digest"] for t in trials} != pilot["workspaceDigests"]):
            raise ValueError("Changed pilot inputs or workspaces")
        for key, choices in (("lexical", None), ("luna", decode(trials, pilot["readerChoices"]))):
            if grade(trials, args.parquet, choices) != pilot["localization"][key]:
                raise ValueError("Changed localization results for " + key)
        print("Reproduced lexical scores and rescored 84 archived choices. No patch solves counted.")
    else:
        trials = load(args.input)
        print(json.dumps(grade(trials, args.parquet, collect(trials, args.answers) if args.answers else None)))
