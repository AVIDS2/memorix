"""Build two trusted local Memorix commits and replay pinned history with one adapter."""
from __future__ import annotations

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from tempfile import TemporaryDirectory
from zipfile import ZipFile

from vmb_inputs import LOCK, audit

ROOT = Path(__file__).resolve().parents[2]
BASE = "b63fdc365323594ad7d379c3c7770e55caac33f8"
SOURCES = ["src", "package.json", "package-lock.json", "tsconfig.base.json", "tsconfig.json",
           "tsup.shared.ts", "tsup.runtime.config.ts"]
BRIDGE = Path("scripts/vibemem/bridge.mjs")
MANIFEST = Path("tests/fixtures/vibemem/js-ts.json")


def hash_file(path):
    return sha256(path.read_bytes()).hexdigest()


def verify_dependencies(source, dependencies):
    lock = hash_file(source / "package-lock.json")
    if lock != hash_file(dependencies / "package-lock.json"):
        raise ValueError("Different dependency lock, supply the matching --baseline-root")
    if not (dependencies / "node_modules/tsup/dist/cli-default.js").is_file():
        raise ValueError("Missing installed build dependencies")
    return lock


def runtime(commit, targets, history, dependencies=ROOT):
    if not re.fullmatch("[0-9a-f]{40}", commit):
        raise ValueError("Expected a full trusted Memorix commit ID")
    # The temporary build shares installed dependencies only. Never build benchmark repositories.
    with TemporaryDirectory(prefix=".tmp-vmb-", dir=dependencies) as tmp:
        root = Path(tmp)
        archive = root / "source.zip"
        subprocess.run(["git", "--no-replace-objects", "archive", "--format=zip", "-o", str(archive),
                        commit, "--", *SOURCES], cwd=ROOT, check=True, timeout=60)
        with ZipFile(archive) as source:
            source.extractall(root)
        lock = verify_dependencies(root, dependencies)
        for path in (MANIFEST, BRIDGE):
            (root / path).parent.mkdir(parents=True, exist_ok=True)
            (root / path).write_bytes((ROOT / path).read_bytes())
        env = {k: os.environ[k] for k in ("PATH", "SYSTEMROOT", "WINDIR", "PATHEXT") if k in os.environ}
        env.update(HOME=tmp, USERPROFILE=tmp, TEMP=tmp, TMP=tmp, TMPDIR=tmp)
        subprocess.run(["node", str(dependencies / "node_modules/tsup/dist/cli-default.js"),
                        "--config", "tsup.runtime.config.ts", "--no-dts"],
                       cwd=root, env=env, stdout=sys.stderr, timeout=180, check=True)
        env.update(MEMORIX_BENCH_ROOT=tmp, PYTHONPATH=os.environ.get("PYTHONPATH", ""))
        proc = subprocess.run([sys.executable, "-B", str(ROOT / "scripts/vibemem/replay.py"),
                               "--cohort", str(targets), str(history)],
                              cwd=root, env=env, stdout=subprocess.PIPE, timeout=1200)
        report = json.loads(proc.stdout)
        if proc.returncode != int(bool(report["failed"])):
            raise RuntimeError("Replay exit status and report disagree")
        return {"commit": commit, "lock": lock, "sdk": hash_file(root / "dist/sdk.js"),
                "native": hash_file(root / "dist/native-memory.js"), **report}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("candidate", help="Full commit ID reviewed for local execution")
    parser.add_argument("targets", type=Path)
    parser.add_argument("history", type=Path)
    parser.add_argument("--baseline-root", type=Path, default=ROOT,
                        help="Trusted v2.2.0 checkout with its own installed locked dependencies")
    args = parser.parse_args()
    targets, history = args.targets.resolve(), args.history.resolve()
    if args.candidate == BASE:
        raise ValueError("Expected two different builds")
    if audit(targets, history)["differences"]:
        raise ValueError("Run the input audit before comparing changed sources")
    result = {"revision": LOCK["revision"], "solverExecuted": False,
              "lock": hash_file(ROOT / "package-lock.json"),
              "adapter": {name: hash_file(Path(__file__).with_name(name)) for name in
                          ("bridge.mjs", "memorix.py", "vmb_inputs.py", "replay.py")},
              "baseline": runtime(BASE, targets, history, args.baseline_root.resolve()),
              "candidate": runtime(args.candidate, targets, history)}
    print(json.dumps(result, separators=(",", ":")))
    raise SystemExit(int(any(result[arm]["failed"] for arm in ("baseline", "candidate"))))
