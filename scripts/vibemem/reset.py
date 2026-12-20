"""Evaluator-only preflight. Inspect an idle, mounted solver root before the first process starts."""
from __future__ import annotations

import argparse
from hashlib import file_digest, sha256
import json
import os
from pathlib import Path
import re
import stat
from tempfile import TemporaryDirectory

from vmb_inputs import LOCK, TASKS, bounded_read, canonical, target_row
from workspace import snapshot, workspace_manifest, write_seed

ARMS = ("off", "v2.2.0", "reviewed", "candidate")
EMPTY = ("home", "cache", "database")
RESOURCES = ("home", "workspace", "cache", "database")


def inspect_root(root, files, packet):
    """Compare every entry with the pinned tree. Never follow a link or read a special file."""
    directories = {"": {*RESOURCES, "input.json"}}
    directories.update({name: set() for name in RESOURCES})
    expected = {"input.json": (0o600, packet)}
    for name, mode, data in files:
        parent = "workspace"
        *parts, leaf = name.split("/")
        for part in parts:
            directories[parent].add(part)
            parent += "/" + part
            directories.setdefault(parent, set())
        directories[parent].add(leaf)
        expected[parent + "/" + leaf] = (mode, data)

    def metadata(path):
        status = path.lstat()
        if getattr(status, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            raise ValueError("Unexpected reparse point")
        return status

    # Parents precede children. Check directory type before listing its contents.
    seen = set()
    for name, children in directories.items():
        path = root / name
        status = metadata(path)
        identity = (status.st_dev, status.st_ino)
        if not stat.S_ISDIR(status.st_mode) or identity in seen:
            raise ValueError("Expected distinct ordinary directories")
        seen.add(identity)
        if any(child.name not in children for child in path.iterdir()):
            raise ValueError("Unexpected entry in solver root")
        # Missing directories and files fail their own lstat below.
    for name, (mode, data) in expected.items():
        path = root / name
        status = metadata(path)
        if not stat.S_ISREG(status.st_mode) or status.st_nlink != 1:
            raise ValueError("Expected private ordinary files")
        if os.name == "posix" and stat.S_IMODE(status.st_mode) != mode:
            raise ValueError("Incorrect solver file permissions")
        if status.st_size != len(data) or bounded_read(path, len(data)) != data:
            raise ValueError("Solver input or workspace bytes differ")
    return os.name == "posix"


def check_seed(folder, delivery, files):
    arm = delivery["arm"]
    packet = bounded_read(folder / (arm + ".json"), 200_000)
    if sha256(packet).hexdigest() != delivery["inputDigest"]:
        raise ValueError("Changed input")
    target = json.loads(packet)
    if canonical(target) != packet:
        raise ValueError("Expected canonical solver input")
    if arm == "off" and ("memory" in target or delivery["history"] or delivery["memoryTokens"]):
        raise ValueError("Unexpected memory in off arm")
    if ("memory" in target) != (delivery["memoryTokens"] > 0):
        raise ValueError("Inconsistent memory delivery")
    target.pop("memory", None)
    target_row(target, folder.name)
    with TemporaryDirectory(prefix="vmb-seed-") as tmp:
        expected = write_seed(Path(tmp) / "seed.tar", files, packet)
    with (folder / arm / "input.tar").open("rb") as stream:
        actual = file_digest(stream, "sha256").hexdigest()
    if actual != expected or actual != delivery["seedDigest"]:
        raise ValueError("Seed does not match pinned files and input")
    return packet


def measure(folder, workspace, delivery, files, root, experiment, resources):
    if (set(resources) != set(RESOURCES) or len(set(resources.values())) != len(RESOURCES)
            or not all(re.fullmatch(r"[a-zA-Z0-9._-]{1,128}", value)
                       for value in (experiment, *resources.values()))):
        raise ValueError("Expected experiment and distinct opaque resource IDs")
    packet = check_seed(folder, delivery, files)
    if not inspect_root(root, files, packet):
        raise ValueError("A scored reset requires POSIX permission checks")
    result = canonical(dict(version=1, id=folder.name, base=workspace["base"], arm=delivery["arm"],
        experiment=experiment, isolated=resources, inputDigest=delivery["inputDigest"],
        seedDigest=delivery["seedDigest"], workspaceDigest=workspace["digest"],
        files=len(files), empty=EMPTY, modesChecked=True))
    with (folder / delivery["arm"] / "reset.json").open("xb") as stream:
        stream.write(result)
    return {"resetDigest": sha256(result).hexdigest(), "solverExecuted": False}


def rehearse(folder, deliveries, files):
    # Build temporary trees only from validated snapshot paths. Never extract an external archive.
    checked = []
    with TemporaryDirectory(prefix="vmb-rehearse-") as tmp:
        for delivery in deliveries:
            packet = check_seed(folder, delivery, files)
            root = Path(tmp) / delivery["arm"]
            for name in RESOURCES:
                (root / name).mkdir(parents=True)
            for name, mode, data in [("input.json", 0o600, packet),
                                     *(("workspace/" + p, m, b) for p, m, b in files)]:
                path = root / name
                path.parent.mkdir(parents=True, exist_ok=True)
                with path.open("xb") as stream:
                    stream.write(data)
                if os.name == "posix":
                    path.chmod(mode)
            modes = inspect_root(root, files, packet)
            (root / "cache" / "prior-run").write_bytes(b"synthetic")
            try:
                inspect_root(root, files, packet)
            except ValueError:
                checked.append(delivery["arm"])
            else:
                raise ValueError("Missed cache contamination")
    return {"rehearsed": checked, "filesPerArm": len(files), "modesChecked": modes,
            "resetRecords": 0, "solverExecuted": False}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path)
    parser.add_argument("id", choices=TASKS)
    parser.add_argument("objects", type=Path)
    commands = parser.add_subparsers(dest="action", required=True)
    commands.add_parser("rehearse")
    read = commands.add_parser("measure")
    read.add_argument("arm", choices=ARMS)
    read.add_argument("root", type=Path)
    read.add_argument("experiment")
    for name in RESOURCES:
        read.add_argument("--" + name, required=True)
    args = parser.parse_args()
    folder = args.destination / args.id
    base = TASKS[args.id]["base"]
    files = snapshot(args.objects, base)
    receipt = json.loads(bounded_read(folder / "receipt.json", 2_000_000))
    deliveries = receipt["deliveries"]
    workspace = workspace_manifest(base, files)
    if (receipt["id"] != args.id or receipt["revision"] != LOCK["revision"]
            or receipt["workspace"] != workspace or sorted(d["arm"] for d in deliveries) != sorted(ARMS)):
        raise ValueError("Staging receipt differs from the pinned workspace")
    if args.action == "rehearse":
        print(json.dumps(rehearse(folder, deliveries, files)))
    else:
        delivery = next(d for d in deliveries if d["arm"] == args.arm)
        print(json.dumps(measure(folder, workspace, delivery, files, args.root, args.experiment,
                                 {k: getattr(args, k) for k in RESOURCES})))
