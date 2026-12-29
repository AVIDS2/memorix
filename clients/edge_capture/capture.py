"""Read-only sensor trigger recorder. Only 'capture' opens a serial port."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

from journal import Journal, export, read, summary, write_mcap
from trigger import Monitor


class LinkLost(OSError):
    """Serial retries exhausted, with the disconnect already committed."""


def emit(journal, monitor, data=b"", boundary=None):
    journal.append(monitor.observe(data, time.perf_counter_ns(), time.time_ns(), boundary))


def connect(name, expected):
    import serial
    from serial.tools.list_ports import comports
    info = next((p for p in comports() if p.device == name), None)
    if not info or (info.vid, info.pid) != (0x303a, 0x1001):
        raise ValueError("Expected USB serial adapter 303a:1001 on the selected port")
    identity = (info.serial_number, info.location)
    if expected is not None and (not all(expected) or identity != expected):
        raise ValueError("Cannot confirm the same USB device on reconnect")
    stream = serial.Serial(port=None, baudrate=115200, timeout=0.2)
    stream.port = name
    stream.dtr = stream.rts = False
    if os.name == "posix":
        stream.exclusive = True
    stream.open()
    return stream, identity


def listen(args, journal, monitor, *, take=None, expected=None):
    import serial
    stream, identity = connect(args.port, expected)
    deadline = time.monotonic() + args.seconds
    retries = args.reconnects
    try:
        emit(journal, monitor, boundary="connected")
        while time.monotonic() < deadline:
            try:
                block = stream.read(1)
                if block:
                    block += stream.read(min(4095, stream.in_waiting))
            except (serial.SerialException, OSError) as error:
                stream.close()
                emit(journal, monitor, boundary="disconnect")
                while retries and time.monotonic() < deadline:
                    retries -= 1
                    time.sleep(1)
                    try:
                        stream, _ = connect(args.port, identity)
                    except (ValueError, serial.SerialException, OSError):
                        continue
                    emit(journal, monitor, boundary="reconnected")
                    break
                else:
                    raise LinkLost("Serial connection lost; recording incomplete") from error
                continue
            emit(journal, monitor, block)
            if take is not None and monitor.counts["ready"] >= take:
                break
    finally:
        stream.close()


def record(args, *, take=None):
    meta = {name: getattr(args, name) for name in ("device", "environment", "profile",
                                                   "firmware", "calibration")}
    meta["source"] = "usb" if args.command == "capture" else "fixture"
    if args.command == "capture":
        from station_clock import boot_id, saved_anchor
        meta["recovery_version"] = 1
        meta["recorder_boot"] = boot_id()
        sample = saved_anchor(meta["recorder_boot"], time.perf_counter_ns())
        if sample:
            meta["pc_anchor"] = sample
        meta["clock"] = time.get_clock_info("perf_counter").implementation
    journal = Journal(args.path, meta, args.limit)
    monitor = Monitor()
    try:
        if args.command == "capture":
            try:
                listen(args, journal, monitor, take=take)
            except LinkLost:
                journal.append([], "disconnected")
                raise
        else:
            last = None
            with args.input.open(encoding="ascii") as f:
                for line in f:
                    mono, wall, raw = json.loads(line)
                    if type(mono) is not int or type(wall) is not int or not isinstance(raw, str) or len(raw) > 8192:
                        raise ValueError("Invalid fixture")
                    journal.append(monitor.observe(bytes.fromhex(raw), mono, wall))
                    last = mono, wall
            if not last:
                raise ValueError("Empty fixture")
        end = last if args.command == "import" else (time.perf_counter_ns(), time.time_ns())
        journal.append(monitor.observe(b"", *end, "closed"), "closed")
    finally:
        journal.close()


def label(value):
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,46}[a-z0-9]|[a-z0-9]", value):
        raise argparse.ArgumentTypeError("Use 1-48 lowercase letters, numbers or internal hyphens")
    return value


def publish(report, memory):
    env = dict(os.environ, MEMORIX_EMBEDDING="off", MEMORIX_AUTO_UPDATE="off", __MEMORIX_HEAP="1")
    proc = subprocess.run(["node", str(Path(__file__).with_name("memory.mjs")), str(memory.resolve())],
                          input=json.dumps(report), encoding="utf8", stdout=subprocess.PIPE,
                          env=env, check=True, timeout=60)
    return json.loads(proc.stdout)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    from pull import configure_pull, run_pull
    configure_pull(commands.add_parser("pull", help="Recover pending summaries over SSH"))
    status = commands.add_parser("status", help="Read a station without opening serial ports")
    target = status.add_mutually_exclusive_group(required=True)
    target.add_argument("--host", help="Known SSH station with the Memorix recorder")
    target.add_argument("--local", action="store_true", help="Measure this host, not a remote board")
    status.add_argument("--login", action="store_true", help="Allow SSH to prompt for login on --host")
    status.add_argument("--device", type=label, required=True)
    status.add_argument("--environment", type=label, required=True)
    status.add_argument("--memory", type=Path, help="Save changes only, in a dedicated directory")
    for command in ("capture", "import", "inspect"):
        sub = commands.add_parser(command)
        sub.add_argument("path", type=Path, help="Dedicated recording file, new for capture/import")
        if command == "inspect":
            sub.add_argument("--mcap", type=Path, help="New optional MCAP recording with JSON events")
            sub.add_argument("--export", type=Path, help="New output directory")
            sub.add_argument("--timeline", type=Path, help="New JSON clock audit for a complete recording")
            sub.add_argument("--frames", type=Path, help="Optional synchronized frame index (JSONL)")
            sub.add_argument("--require-pairs", action="store_true",
                             help="Require a bounded exposure for each ready trigger before export or publication")
            sub.add_argument("--memory", type=Path, help="Dedicated Memorix directory for this station")
            continue
        if command == "capture":
            sub.add_argument("--port", required=True)
            sub.add_argument("--seconds", type=int, default=30)
            sub.add_argument("--reconnects", type=int, default=0)
        else:
            sub.add_argument("--input", type=Path, required=True)
        for name in ("device", "environment", "profile"):
            sub.add_argument("--" + name, type=label, required=True)
        sub.add_argument("--firmware", type=label, default="unknown")
        sub.add_argument("--calibration", type=label, default="unknown")
        sub.add_argument("--limit", type=int, default=4096)
    args = parser.parse_args()
    if args.command == "pull":
        return run_pull(args)
    if args.command == "status":
        from station_status import check
        if args.login and not args.host:
            parser.error("--login requires --host")
        result = check(args.host, args.device, args.environment, args.memory, login=args.login)
        print(json.dumps(result, indent=2))
        return 0 if result["link"] == "online" else 75
    if args.command == "capture" and not (1 <= args.seconds <= 86400 and 0 <= args.reconnects <= 60):
        parser.error("Use 1–86400 seconds and 0–60 reconnect attempts")
    if args.command != "inspect":
        record(args)
    capture = read(args.path)
    report = summary(capture)
    if args.command == "inspect":
        if args.require_pairs and not args.frames:
            parser.error("--require-pairs needs --frames and --timeline")
        if args.frames and not args.timeline:
            parser.error("--frames needs --timeline")
        if args.timeline:
            from alignment import timeline, associate, read_frames
            audit = timeline(capture)
            if args.frames:
                audit["association"] = associate(audit, read_frames(args.frames))
            with args.timeline.open("x", encoding="utf8") as output:
                json.dump(audit, output, allow_nan=False)
            if args.require_pairs and not audit["association"]["complete"]:
                sys.exit("Incomplete or uncertain frame pairing. Review the timeline before export.")
        if args.export:
            export(capture, args.export)
        if args.mcap:
            write_mcap(capture, args.mcap)
        if args.memory:
            if report["status"] != "closed":
                parser.error("Recovery snapshot only. Do not publish an unfinished session")
            for k in ("device", "environment", "profile", "firmware", "calibration"):
                label(report["metadata"][k])
            report["memory"] = publish(report, args.memory)
    print(json.dumps(report, indent=2))
    if args.command != "inspect" and not report["retained_ready"]:
        sys.exit("No synchronized trigger. Inspect the recording for diagnostics.")


if __name__ == "__main__":
    sys.exit(main())
