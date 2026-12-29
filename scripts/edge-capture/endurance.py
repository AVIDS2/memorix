"""One explicitly armed N3 experiment. Each new process starts a fresh timed attempt."""
import argparse
import fcntl
import hashlib
import json
import os
import socket
from pathlib import Path
import subprocess
import time
from types import SimpleNamespace

from live_soak import StopRequested, boot_id, checkpoint, label, run

LOCK = Path("/tmp/memorix-station.lock")
LIMIT = 3
WAIT_SECONDS = 1800


def watchdog():
    """Only the actual supervisor/read loop may report liveness to systemd."""
    address = os.environ.get("NOTIFY_SOCKET")
    interval = int(os.environ.get("WATCHDOG_USEC", "0")) / 3_000_000
    if not address or interval <= 0 or int(os.environ.get("WATCHDOG_PID", os.getpid())) != os.getpid():
        return lambda: None
    if address.startswith("@"):
        address = "\0" + address[1:]
    due = 0

    def pulse():
        nonlocal due
        now = time.monotonic()
        if now >= due:
            with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as sock:
                sock.settimeout(1)
                sock.sendto(b"WATCHDOG=1", address)
            due = now + interval

    return pulse


def read(path):
    return json.loads(path.read_bytes()) if path.exists() else {}


def identify(port=None):
    from serial.tools.list_ports import comports
    for dev in comports():
        if (dev.vid, dev.pid) != (0x303a, 0x1001) or not dev.serial_number or not dev.location:
            continue
        if port is None or dev.device == port:
            identity = (dev.serial_number, dev.location)
            yield dev.device, identity, hashlib.sha256(json.dumps(identity).encode()).hexdigest()


def arm(root, seconds, port):
    if not 5 <= seconds <= 86400 or not port:
        raise ValueError("Specify a port and 5..86400 seconds")
    (_, _, device), = identify(port)
    root.mkdir(mode=0o700)
    checkpoint(root/"job.json", dict(seconds=seconds, device=device))


def waiting(fd, locks=Path("/proc/locks")):
    """Linux lists a blocked flock (sensor uses flock -w 900) with an arrow."""
    st = os.fstat(fd)
    key = f"{os.major(st.st_dev):02x}:{os.minor(st.st_dev):02x}:{st.st_ino}"
    return any("->" in line and key in line.split() for line in locks.read_text().splitlines())


def available(port):
    # Never open the tty to check availability. The shared lease is authoritative.
    p = subprocess.run(["fuser", port], capture_output=True, timeout=3)
    return p.returncode == 1 and not p.stderr and Path(port).exists()


def acquire(path, create=True):
    fd = os.open(path, (os.O_CREAT if create else 0) | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return os.fdopen(fd, "r+")
    except BlockingIOError:
        os.close(fd)
        return None


def finish(root, state, attempt):
    checkpoint(root/"done.json", dict(state=state, attempt=attempt))


def status(root):
    done = read(root/"done.json")
    attempts = sorted(root.glob("attempt-*"))
    history = []
    for folder in attempts:
        sample = read(folder/"status.json")
        if sample.get("state") in ("running", "starting", None):
            if sample.get("boot") != boot_id():
                sample["state"] = "interrupted"
            elif time.perf_counter_ns() - sample["sample_mono_ns"] > 90_000_000_000:
                sample["state"] = "stale"
        history.append(sample)
    if not done:
        try:
            guard = acquire(root/"worker.lock", create=False)
        except FileNotFoundError:
            return dict(state="inactive", attempts=history)
        if guard:
            guard.close()
            state = "inactive"
        elif history and history[-1]["state"] in ("running","starting","stale"):
            state = history[-1]["state"]
        else:
            state = "waiting"
    return dict(state=done["state"] if done else state, attempts=history)


def recover(root):
    """Seal abandoned segments. Never add time across power loss, crashes or handoff."""
    attempts = sorted(root.glob("attempt-*"))
    for folder in attempts:
        sample = read(folder/"status.json")
        if sample.get("state") in ("running", "starting", None):
            sample.update(state="interrupted", interruption=(
                "unknown" if not sample.get("boot") else
                "reboot" if sample["boot"] != boot_id() else "worker-exit"))
            checkpoint(folder/"status.json", sample)
        if sample["state"] in ("passed", "review", "stopped"):
            finish(root, sample["state"], folder.name)
            break
    return len(attempts)


def supervise(root, lock=LOCK, idle=45, wait_seconds=WAIT_SECONDS):
    job = read(root/"job.json")
    if not job or not boot_id():
        raise RuntimeError("Missing armed job or boot identity")
    guard = acquire(root/"worker.lock")
    if not guard:
        raise RuntimeError("Another worker owns this job")
    with guard:
        pulse = watchdog()
        count = recover(root)
        until = time.monotonic() + idle
        deadline = until + wait_seconds
        reason = "device"
        while not (root/"done.json").exists():
            pulse()
            if (root/"STOP").exists() or count >= LIMIT:
                finish(root, "stopped" if (root/"STOP").exists() else "exhausted", count)
                break
            if time.monotonic() >= deadline:
                checkpoint(root/"done.json", dict(state="wait-timeout", attempt=count, reason=reason))
                break
            if time.monotonic() < until:
                time.sleep(1)
                continue
            devices = [d for d in identify() if d[2] == job["device"]]
            until = time.monotonic() + 10
            if len(devices) != 1:
                reason = "device"
                continue
            port, identity, _ = devices[0]
            reason = "shared-lock"
            lease = acquire(lock)
            if not lease:
                until = time.monotonic() + max(10, idle)
                continue
            with lease:
                if waiting(lease.fileno()):
                    continue
                if not available(port):
                    reason = "port"
                    continue
                count += 1
                folder = root/f"attempt-{count:02d}"
                yielded = False
                next_check = 0

                def check(now):
                    nonlocal yielded, next_check
                    pulse()
                    if (root/"STOP").exists():
                        raise StopRequested()
                    if now >= next_check:
                        next_check = now + 500_000_000
                        if waiting(lease.fileno()):
                            yielded = True
                            raise StopRequested()

                args = SimpleNamespace(port=port, seconds=job["seconds"], reconnects=0)
                result = run(args, folder, check, identity)
                if yielded:
                    result["state"] = "yielded"
                    checkpoint(folder/"status.json", result)
                elif result["state"] != "silent":
                    finish(root, result["state"], folder.name)
            until = time.monotonic() + max(10, idle)
            deadline = until + wait_seconds
            reason = "device"


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("action", choices=["arm", "run", "status", "stop"])
    p.add_argument("name", type=label)
    p.add_argument("--port")
    p.add_argument("--seconds", type=int, default=86400)
    args = p.parse_args()
    root = Path("data")/args.name
    if args.action == "arm":
        arm(root, args.seconds, args.port)
    elif not (root/"job.json").is_file():
        p.error("Unknown job")
    elif args.action == "run":
        supervise(root)
    elif args.action == "stop":
        (root/"STOP").touch()
    print(json.dumps(status(root)))
