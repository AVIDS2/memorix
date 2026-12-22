"""Offline JS patch pilot for eslint/doctrine #158. Not an official solver score.

Run on an isolated Linux evaluator with trusted Node and Mocha dependencies.
Only the evaluator accesses the test and reference changes. No target installs.
"""
import argparse
from collections import Counter
from hashlib import sha256
import json
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory

from vmb_inputs import LOCK, TASKS, bounded_read, canonical
from workspace import snapshot

KEY = "eslint__doctrine-158"
ARMS = ("recent", "candidate", "off", "v2.2.0")
DIGESTS = {"test_patch": "9788b0dd930e7d9072f3ff6c28460e5d4d00fe3af92e61455b69ca36d0edb301",
           "patch": "18b1c8ff101c395104df04b6308ce41e440352db8d673aabab25ff3089d3a000"}


def prepare_inputs(data, trials, output, history=None):
    from anchors import augment
    from localize import load
    trial = next(t for t in load(trials) if t["id"] == KEY)
    files = snapshot(data / "sources" / (KEY + ".git") / "objects", TASKS[KEY]["base"])
    output.mkdir(exist_ok=False)
    for i, arm in enumerate(ARMS):
        folder = output / str(i)
        folder.mkdir()
        memory = trial["arms"][arm]["memory"]
        if history and arm == "candidate":
            memory = augment(memory, TASKS[KEY], history, files)
        (folder / "task.json").write_bytes(canonical({"issue": trial["issue"], "history": memory}))
        for name, _, body in files:
            if name.startswith(("lib/", "test/")) or name == "package.json":
                path = folder / name
                path.parent.mkdir(exist_ok=True, parents=True)
                path.write_bytes(body)


def extract_tests(data, parquet):
    from io import BytesIO
    import pyarrow.parquet as pq
    body = bounded_read(parquet, 50_000_000)
    if sha256(body).hexdigest() != LOCK["parquet"]:
        raise ValueError("Wrong evaluator table")
    table = pq.read_table(BytesIO(body), columns=["instance_id", *DIGESTS])
    row = next(r for r in table.to_pylist() if r["instance_id"] == KEY)
    for name in DIGESTS:
        with (data / (name + ".diff")).open("xb") as stream:
            stream.write(row[name].encode())


def build_runtime(deps, root):
    node = bounded_read(deps / "package/bin/node", 130_000_000)
    if sha256(node).hexdigest() != "1abce2374a485bddae3c27b17a3e3143e2780232026e627c4fe74ddde3f380a1":
        raise ValueError("Expected Node 22.14.0 Linux x64")
    (root / "node").write_bytes(node)
    (root / "node").chmod(0o755)
    shutil.copytree(deps / "node_modules", root / "node_modules", ignore=shutil.ignore_patterns(".bin"))
    for binary in ["/usr/bin/setpriv", "/lib64/ld-linux-x86-64.so.2"] + [
        "/lib/x86_64-linux-gnu/" + so for so in ("libdl.so.2", "libstdc++.so.6", "libm.so.6",
        "libgcc_s.so.1", "libpthread.so.0", "libc.so.6", "libcap-ng.so.0")
    ]:
        target = root / binary[1:]
        target.parent.mkdir(exist_ok=True, parents=True)
        shutil.copyfile(binary, target)
        target.chmod(0o755)


def run_case(root, base, patches, proposal=None, reference=False):
    names = []
    for name, _, body in base:
        if proposal and name.startswith("lib/"):
            change = proposal / name
            if not change.resolve(strict=True).is_relative_to(proposal.resolve(strict=True)):
                raise ValueError("Proposal escaped its directory")
            body = bounded_read(change, 250_000)
        dest = root / name
        dest.parent.mkdir(exist_ok=True, parents=True)
        dest.write_bytes(body)
        if name.startswith("lib/"):
            names.append([name, sha256(body).hexdigest()])
    env = {"PATH": "/usr/bin:/usr/sbin", "HOME": "/", "LANG": "C", "GIT_CONFIG_NOSYSTEM": "1"}
    for kind in (["test_patch", "patch"] if reference else ["test_patch"]):
        subprocess.run(["git", "apply", "--whitespace=nowarn", "-"], input=patches[kind],
                       env=env, cwd=root, timeout=10, capture_output=True, check=True)
    # New namespaces, private root with no /proc or host directories, no inherited
    # handles, no network, no capabilities and no privileges on the next exec.
    cmd = ["unshare", "-Urnmpf", "--kill-child", "chroot", str(root), "/usr/bin/setpriv",
           "--bounding-set=-all", "--no-new-privs", "/node", "--max-old-space-size=192",
           "/node_modules/mocha/bin/_mocha", "--no-config", "--no-package",
           "--reporter", "json", "--timeout", "3000", "test/*.js"]
    proc = subprocess.run(cmd, env=env, cwd=root, stdin=subprocess.DEVNULL,
                          capture_output=True, timeout=30)
    if not proc.stdout.lstrip().startswith(b"{"):
        raise RuntimeError("No Mocha output, check evaluator runtime and dependencies")
    result = json.loads(proc.stdout)
    if proc.returncode != len(result["failures"]) or result["pending"]:
        raise ValueError("Inconsistent verdict or pending tests")
    # Mocha permits multiple tests with the same name within a suite.
    checks, seen = {}, Counter()
    for row in result["tests"]:
        key = (row["file"], row["fullTitle"], row["title"])
        seen[key] += 1
        checks[(*key, seen[key])] = not row["err"]
    if sum(checks.values()) != len(result["passes"]) or len(checks) != len(result["passes"]) + len(result["failures"]):
        raise ValueError("Missing test results")
    return checks, sha256(canonical(names)).hexdigest()


def evaluate(data, proposals):
    files = snapshot(data / "sources" / (KEY + ".git") / "objects", TASKS[KEY]["base"])
    patches = {name: bounded_read(data / (name + ".diff"), 1_000_000) for name in DIGESTS}
    if any(sha256(content).hexdigest() != DIGESTS[name] for name, content in patches.items()):
        raise ValueError("Unexpected evaluator patch")
    with TemporaryDirectory() as tmp:
        runtime = Path(tmp) / "runtime"
        runtime.mkdir()
        build_runtime(data / "pilot-deps", runtime)

        def run(**options):
            with TemporaryDirectory(dir=tmp) as current:
                root = Path(current)
                shutil.copytree(runtime, root, dirs_exist_ok=True)
                return run_case(root, files, patches, **options)

        before, _ = run()
        reference, _ = run(reference=True)
        failing = {name for name, passed in before.items() if not passed}
        titles = {k[2] for k in before}
        failed_titles = {k[2] for k in failing}
        checksums = [sha256(canonical(sorted(names))).hexdigest() for names in
                     (failed_titles, titles - failed_titles)]
        if (checksums != [
                "c0a5995245bf10f57c35e54a0509c71e155e3b31fbbb30bd1a7ad4e800b84b63",
                "d4cdfc170430d21e9138a317f04b07f9476f0df69c323f037947386f686191d7"]
                or len(failing) != 2 or reference.keys() != before.keys() or not all(reference.values())):
            raise ValueError(f"Pilot controls failed: {len(failing)} failures in {len(before)} base tests")
        results = {}
        for i, arm in enumerate(ARMS):
            actual, change = run(proposal=proposals / str(i))
            if actual.keys() != before.keys():
                raise ValueError("Changed test set")
            results[arm] = {"implementationDigest": change, "fixed": sum(actual[n] for n in failing),
                            "regressions": sum(passed and not actual[n] for n, passed in before.items()),
                            "passed": all(actual.values())}
        return {"id": KEY, "tests": len(before), "uniqueTitles": len(titles), "baseFailures": len(failing),
                "referenceFailures": 0, "official": False, "results": results}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("data", type=Path)
    parser.add_argument("--proposals", type=Path)
    actions = parser.add_mutually_exclusive_group()
    actions.add_argument("--extract", type=Path, help="Evaluator only: pinned parquet")
    actions.add_argument("--prepare", type=Path, help="Private input from localize.py prepare")
    parser.add_argument("--history", type=Path, help="Post-hoc repeat only: add edit locations")
    args = parser.parse_args()
    if args.history and not args.prepare:
        parser.error("--history requires --prepare")
    if args.extract:
        extract_tests(args.data, args.extract)
    elif args.prepare:
        if not args.proposals:
            parser.error("--prepare requires a new --proposals directory")
        prepare_inputs(args.data, args.prepare, args.proposals, args.history)
    else:
        print(json.dumps(evaluate(args.data.resolve(), args.proposals or args.data / "repair")))
