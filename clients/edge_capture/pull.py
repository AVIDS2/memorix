"""Host-side pull of closed summaries over SSH. No board-side Node or model service."""
import argparse
import json
from pathlib import Path
import re
import shlex
import subprocess
import time

from board import PAGE_SIZE, fingerprint
from capture import label, publish
from station_clock import anchor, window


def remote(target, *args, batch=False):
    if not re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_@.:-]*", target):
        raise ValueError("Use an SSH host or user@host")
    command = 'cd "$HOME/memorix" && sh current/scripts/edge-capture/station.sh ' + shlex.join(args)
    options = ["-o", "ClearAllForwardings=yes", "-o", "NumberOfPasswordPrompts=1"]
    if batch:
        options.extend(["-o", "BatchMode=yes"])
    result = subprocess.run(
        ["ssh", "-T", *options, "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=6",
         target, command], stdout=subprocess.PIPE, check=True, timeout=45)
    return json.loads(result.stdout)


def pull(request, device, environment, memory, *, save=publish):
    mono = time.perf_counter_ns()
    start = time.time_ns()
    data = request("offer", device, environment)
    end = time.time_ns()
    health = data["health"]
    anchor(health, start, end, time.perf_counter_ns()-mono)
    results = []
    for item in data["records"]:
        name, report, receipt = item["name"], item["report"], item["receipt"]
        m = report["metadata"]
        interrupted = report["status"] == "interrupted"
        disconnected = (report.get("termination") == "serial-disconnect"
                        and report["counts"].get("disconnect", 0) > 0)
        if (report["status"] not in ("closed","interrupted") or "events" in report or
                (interrupted and (m["source"] != "usb" or not m.get("recorder_boot") or
                                  not health.get("recorder_boot") or
                                  (m["recorder_boot"] == health["recorder_boot"] and not disconnected))) or
                (m["device"], m["environment"]) != (device, environment) or
                receipt != fingerprint(report)):
            raise ValueError("Invalid summary or unexpected station")
        timing = window(report, health)
        saved = save(report, memory)
        if request("ack", name, receipt).get("archived") != name:
            raise RuntimeError("Missing board acknowledgement")
        results.append(dict(file=name, source=m["source"], status=report["status"], valid=report["valid"],
                            ready=report["retained_ready"], timing=timing, memory=saved))
    return dict(health=health, delivered=results, unfinished_or_invalid=data["unfinished_or_invalid"])


def retry_remote(target, *args):
    # The board validates the same receipt on both the original and a repeated ACK.
    for attempt in range(3):
        try:
            return remote(target, *args)
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as exc:
            if attempt == 2 or getattr(exc, "returncode", 255) not in (75, 255):
                raise
            time.sleep(2**attempt)


def recover(request, device, environment, memory, max_pages, *, save=publish):
    """Drain a bounded backlog. A full last page never proves the queue is empty."""
    if not 1 <= max_pages <= 32:
        raise ValueError("Use 1..32 pages")
    delivered = []
    for page in range(1, max_pages + 1):
        result = pull(request, device, environment, memory, save=save)
        delivered.extend(result["delivered"])
        full = len(result["delivered"]) == PAGE_SIZE
        if not full:
            break
    return dict(result, delivered=delivered, pages=page, may_have_more=full)


def configure_pull(parser):
    parser.add_argument("host")
    parser.add_argument("--device", type=label, required=True)
    parser.add_argument("--environment", type=label, required=True)
    parser.add_argument("--memory", type=Path, required=True)
    parser.add_argument("--max-pages", type=int, default=1, help="1..32 offers of up to 8 batches each")


def run_pull(args):
    result = recover(lambda *cmd: retry_remote(args.host, *cmd), args.device, args.environment,
                     args.memory, args.max_pages)
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    configure_pull(parser)
    run_pull(parser.parse_args())
