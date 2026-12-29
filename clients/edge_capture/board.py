"""Linux edge endpoint, called over SSH from a private Memorix directory."""
import argparse
import hashlib
import json
from pathlib import Path
import platform
import re
import shutil
import sqlite3
from station_clock import boot_id, stamp

from capture import label
from journal import read, summary

PAGE_SIZE = 8


def health():
    thermal = Path("/sys/class/thermal/thermal_zone0/temp")
    try:
        temperature = int(thermal.read_text()) / 1000
    except (OSError, ValueError):
        temperature = None
    uptime = Path("/proc/uptime")
    return dict(**stamp(), uptime_s=int(float(uptime.read_text().split()[0])) if uptime.exists() else None,
                arch=platform.machine(), python=platform.python_version(), temperature_c=temperature,
                free_mib=shutil.disk_usage(".").free // 2**20)


def fingerprint(report):
    return hashlib.sha256(json.dumps(report, sort_keys=True, allow_nan=False).encode()).hexdigest()


def closed(path):
    if path.is_symlink() or not path.is_file():
        raise ValueError("Expected a regular recording")
    batch = read(path)
    if batch["status"] != "closed":
        # A terminal disconnect or a later boot proves the old writer has stopped.
        m = batch["metadata"]
        current = boot_id()
        disconnected = (batch["status"] == "disconnected" and batch["events"]
                        and batch["events"][-1]["kind"] == "disconnect")
        rebooted = batch["status"] == "open" and current != m.get("recorder_boot")
        if not (m.get("source") == "usb" and current and m.get("recorder_boot")
                and batch["total"] and (disconnected or rebooted)):
            raise ValueError("Recording not finalized")
        batch["status"] = "interrupted"
        if disconnected:
            batch["termination"] = "serial-disconnect"
    return summary(batch)


def offer(directory, device, environment):
    records, skipped = [], []
    for path in sorted((directory / "outbox").glob("*.db")):
        if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,62}\.db", path.name):
            continue
        try:
            report = closed(path)
            m = report["metadata"]
            if (m["device"], m["environment"]) != (device, environment):
                continue
        except (ValueError, OSError, sqlite3.Error, KeyError, TypeError, IndexError, OverflowError):
            skipped.append(path.name)
            continue
        records.append(dict(name=path.name, report=report, receipt=fingerprint(report)))
        if len(records) == PAGE_SIZE:
            break
    return dict(health=health(), records=records, unfinished_or_invalid=skipped)


def acknowledge(directory, name, receipt):
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,62}\.db", name):
        raise ValueError("Invalid recording name")
    src = directory / "outbox" / name
    dest = directory / "delivered" / name
    if not src.exists() and not src.is_symlink() and dest.exists() and fingerprint(closed(dest)) == receipt:
        return  # Lost SSH response after successful rename.
    if fingerprint(closed(src)) != receipt:
        raise ValueError("Recording changed since transfer")
    if dest.exists() or dest.is_symlink():
        raise FileExistsError("Already archived under that name")
    src.rename(dest)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    commands.add_parser("status")
    fetch = commands.add_parser("offer")
    fetch.add_argument("device", type=label)
    fetch.add_argument("environment", type=label)
    ack = commands.add_parser("ack")
    ack.add_argument("name")
    ack.add_argument("receipt")
    args = parser.parse_args()
    base = Path.cwd()
    if args.action == "status":
        result = health()
    elif args.action == "offer":
        result = offer(base, args.device, args.environment)
    else:
        acknowledge(base, args.name, args.receipt)
        result = {"archived": args.name}
    print(json.dumps(result, allow_nan=False))


if __name__ == "__main__":
    main()
