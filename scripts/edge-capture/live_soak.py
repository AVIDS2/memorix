"""Bounded hardware endurance check. Run via station.sh soak with the shared serial lock."""
import argparse
import json
import os
from pathlib import Path
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "clients" / "edge_capture"))
from board import health
from capture import label, listen
from trigger import Monitor, QUIET_NS
from station_clock import boot_id


def checkpoint(path, data):
    """A power loss may drop the latest interval but must not truncate the last checkpoint."""
    tmp = path.with_suffix(".tmp")
    with tmp.open("w", encoding="utf8") as f:
        json.dump(data, f, allow_nan=False)
        f.write("\n")
        f.flush()
        os.fsync(f.fileno())
    tmp.replace(path)
    if os.name == "posix":
        fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


class StopRequested(Exception):
    pass


class NoProgress(Exception):
    """Serial reads still return, but no usable packets arrive."""


class LowSpace(Exception):
    """Preserve the board's remaining storage for its other users."""


class Progress:
    """Keep counts and cadence, without writing every packet to the TF card."""
    def __init__(self, folder, seconds, monitor, control=None):
        self.boot = boot_id()
        self.control = control
        self.folder = folder
        self.seconds = seconds
        self.monitor = monitor
        self.start = self.last = self.first = None
        self.max_gap_ns = 0
        self.next_write = 0
        self.peak_c = None
        self.minimum_free_mib = None
        self.after_sync_noise = 0

    def append(self, events):
        for e in events:
            if e["kind"] == "connected":
                self.start = e["host_ns"]
            elif e["kind"] == "ready":
                now = e["host_ns"]
                if self.last is not None:
                    self.max_gap_ns = max(self.max_gap_ns, now - self.last)
                else:
                    self.first = now
                self.last = now
            elif e["kind"] == "discarded-bytes" and self.first is not None:
                self.after_sync_noise += e["amount"]
        now = time.perf_counter_ns()
        if (self.folder/"STOP").exists():
            raise StopRequested()
        if self.control:
            self.control(now)
            anchor = self.last if self.last is not None else self.start
            if anchor is not None and now - anchor >= 30_000_000_000:
                raise NoProgress()
        if now >= self.next_write:
            self.write("running", now)
            self.next_write = now + 60_000_000_000

    def write(self, state, now):
        sample = health()
        temp, free = sample["temperature_c"], sample["free_mib"]
        if temp is not None:
            self.peak_c = temp if self.peak_c is None else max(temp, self.peak_c)
        self.minimum_free_mib = free if self.minimum_free_mib is None else min(self.minimum_free_mib,free)
        if self.control and free < 256 and state in ("starting","running"):
            raise LowSpace()
        counts = dict(self.monitor.counts)
        elapsed = 0 if self.start is None else now-self.start
        anomalies = ["disconnect","reconnected","silence","partial-bytes","clock-discontinuity",
                     "missing-ids","crc-error","invalid-lane","duplicate","stale-or-reset","wall-rollback"]
        reasons = [key for key in anomalies if counts.get(key)]
        if self.minimum_free_mib < 256:
            reasons.append("low-space")
        if self.after_sync_noise:
            reasons.append("noise-after-sync")
        if self.last is None:
            reasons.append("no-ready")
        elif (self.first-self.start > QUIET_NS or now-self.last > QUIET_NS or
              self.max_gap_ns > QUIET_NS):
            reasons.append("gap")
        if state == "finished":
            if elapsed < self.seconds*10**9:
                reasons.append("short-run")
            state = "review" if reasons else "passed"
        result = dict(state=state, requested_s=self.seconds, elapsed_s=round(elapsed/1e9,3),
                      counts=counts, max_ready_gap_ms=round(self.max_gap_ns/1e6,3),
                      peak_sampled_c=self.peak_c, minimum_free_mib=self.minimum_free_mib,
                      noise_after_sync=self.after_sync_noise, reasons=reasons)
        result.update(boot=self.boot, sample_mono_ns=now, pid=os.getpid())
        checkpoint(self.folder/"status.json", result)
        return result


def run(args, folder, control=None, expected=None):
    folder.mkdir(mode=0o700)
    monitor=Monitor()
    progress=Progress(folder,args.seconds,monitor,control)
    state="failed"
    try:
        if control:
            progress.write("starting",time.perf_counter_ns())
        if expected is None:
            listen(args,progress,monitor)
        else:
            listen(args,progress,monitor,expected=expected)
        state="finished"
    except StopRequested:
        state="stopped"
    except NoProgress:
        state="silent"
    except LowSpace:
        state="review"
    finally:
        result=progress.write(state,time.perf_counter_ns())
    return result


if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("name",type=label)
    p.add_argument("--port",required=True)
    p.add_argument("--seconds",type=int,required=True)
    p.add_argument("--reconnects",type=int,default=3)
    args=p.parse_args()
    if not 5<=args.seconds<=86400 or not 0<=args.reconnects<=60:
        p.error("Use 5..86400 seconds and 0..60 retries")
    result=run(args,Path("data")/args.name)
    print(json.dumps(result))
    sys.exit(0 if result["state"]=="passed" else 1)
