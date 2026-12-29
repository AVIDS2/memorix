"""Offline ColorArrangement replay, evidence review and regression checking."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys

from diagnosis import diagnose
from recordings import check_parquet, manifest, read_episode, require

HERE = Path(__file__).resolve().parent


def remember(args, summaries, history):
    request = dict(episodes=summaries, history=history, directory=str(args.memory.resolve()), device=args.device,
                   environment=args.environment, profile=args.profile, review=args.review,
                   note=args.note, retire=args.retire)
    env = dict(os.environ, MEMORIX_EMBEDDING="off", MEMORIX_AUTO_UPDATE="off", __MEMORIX_HEAP="1")
    result = subprocess.run(["node", str(HERE / "memory.mjs")], env=env, encoding="utf-8",
                            input=json.dumps(request), stdout=subprocess.PIPE, check=True)
    return json.loads(result.stdout)


def check_expected(path, summaries):
    expected = json.loads(path.read_bytes())
    actual = {s["episode"]: s for s in summaries}
    require(expected and isinstance(expected, dict), "Empty regression specification")
    for episode, fields in expected.items():
        require(episode in actual and isinstance(fields, dict) and fields, f"Missing case {episode}")
        for key, value in fields.items():
            require(key in actual[episode] and actual[episode][key] == value,
                    f"Regression: {episode} {key} expected {value}, got {actual[episode].get(key)}")


def run(args):
    records = manifest(args.dataset)
    prior = manifest(args.history) if args.history else []
    require(len(records) + len(prior) <= 256, "Split dataset into smaller batches")
    require(sum(item["steps"] for item in records + prior) <= 100_000, "Split dataset into smaller batches")
    history = []
    for item in prior:
        rows, frame_digest = read_episode(args.history, item, args.source)
        summary, _ = diagnose(item, rows)
        summary["cameraDigest"] = frame_digest
        history.append(summary)
    episodes = []
    selected = False
    count = 0
    image_bytes = 0
    for item in records:
        count += item["steps"]
        frames = {} if args.html else None
        rows, frame_digest = read_episode(args.dataset, item, args.source, frames)
        if frames:
            image_bytes += sum(len(encoded) for encoded in frames.values())
            require(image_bytes <= 96 * 1024 * 1024, "Split report into smaller batches")
        summary, timeline = diagnose(item, rows)
        summary["cameraDigest"] = frame_digest
        if args.parquet and summary["episode"] == args.episode:
            check_parquet(args.parquet, args.index, rows)
            selected = True
        episodes.append(dict(summary=summary, timeline=timeline, images=frames))
    require(not args.parquet or selected, "Episode for LeRobot comparison not found")
    summaries = [e["summary"] for e in episodes]
    require(all(s["started"] < summaries[0]["started"] for s in history),
            "History must precede the current batch")
    if args.expect:
        check_expected(args.expect, summaries)
    for name in (args.review, args.retire):
        if name:
            require(any(s["episode"] == name and s["finding"] in
                        ("unfinished", "score-without-contact", "inconsistent-stages")
                        for s in summaries), "Expected a diagnostic episode")
    memory = remember(args, summaries, history) if args.memory else None
    if memory:
        for entry, case in zip(memory.pop("result"), episodes, strict=True):
            case["memory"] = entry
    findings = {}
    for s in summaries:
        findings[s["finding"]] = findings.get(s["finding"], 0) + 1
    stats = dict(episodes=len(records), steps=count, frames=sum(s["frames"] for s in summaries),
                 findings=findings, priorCases=sum("previous" in e.get("memory", {}) for e in episodes),
                 reviewedHints=sum("review" in e.get("memory", {}) for e in episodes))
    report = dict(source=args.source, memory=memory, stats=stats, episodes=episodes)
    if args.parquet:
        report["parquet"] = dict(episode=args.episode, index=args.index, aligned=True)
    if args.html:
        page = (HERE / "viewer.html").read_text(encoding="utf8")
        payload = json.dumps(report, ensure_ascii=True, allow_nan=False, separators=(",", ":"))
        with args.html.open("x", encoding="utf8") as output:
            output.write(page.replace("/*REPLAY_DATA*/", payload.replace("<", "\\u003c")))
    for e in episodes:
        e.pop("images")
    if not args.timeline:
        for e in episodes:
            e.pop("timeline")
    return report


def identifier(text):
    if not re.fullmatch("[a-z0-9][a-z0-9-]{0,47}", text) or text.endswith("-"):
        raise argparse.ArgumentTypeError("Use a lowercase alphanumeric ID with internal hyphens")
    return text


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dataset", type=Path, help="Local directory with episodes_manifest.json")
    parser.add_argument("--source", choices=("jsonl", "mcap", "both"), default="jsonl")
    parser.add_argument("--html", type=Path, help="New standalone file, includes MCAP frames if available")
    parser.add_argument("--timeline", action="store_true", help="Include all steps in stdout JSON")
    parser.add_argument("--expect", type=Path, help="Check recorded regression expectations before writes")
    parser.add_argument("--memory", type=Path, help="Dedicated local Memorix data directory")
    parser.add_argument("--history", type=Path, help="Recheck an earlier batch without importing it")
    for field in ("device", "environment", "profile"):
        parser.add_argument("--" + field, type=identifier)
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--review", metavar="EPISODE")
    group.add_argument("--retire", metavar="EPISODE")
    parser.add_argument("--note", help="Human-reviewed diagnostic check, never a control command")
    parser.add_argument("--parquet", type=Path, help="LeRobot data shard to cross-check")
    parser.add_argument("--episode", help="Matching found34 episode for --parquet")
    parser.add_argument("--index", type=int, help="LeRobot episode_index in --parquet")
    args = parser.parse_args()
    if any((args.memory, args.device, args.environment, args.profile, args.review, args.retire, args.history)):
        if not all((args.memory, args.device, args.environment, args.profile)):
            parser.error("Memory requires --memory --device --environment --profile")
    if (args.note is not None) != bool(args.review) or (args.review and not 1 <= len(args.note.strip()) <= 500):
        parser.error("Use --review EPISODE --note TEXT (1–500 characters)")
    flags = (bool(args.parquet), bool(args.episode), args.index is not None)
    if any(flags) and (not all(flags) or args.index < 0):
        parser.error("Use --parquet FILE --episode EPISODE --index N")
    if args.html and args.html.suffix.lower() != ".html":
        parser.error("Use an .html filename")
    if args.html and (args.html.exists() or args.html.is_symlink() or not args.html.parent.is_dir()):
        parser.error("Choose an unused HTML path in an existing directory")
    report = run(args)
    print(json.dumps(report, ensure_ascii=True, allow_nan=False))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, TypeError, OSError, ImportError, subprocess.CalledProcessError) as exc:
        sys.exit(f"Replay failed: {exc}")
