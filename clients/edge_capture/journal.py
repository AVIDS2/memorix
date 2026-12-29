"""Bounded recording files. Summaries only enter Memorix through the public SDK."""
from collections import Counter
from contextlib import closing
import hashlib
import json
from pathlib import Path
import shutil
import sqlite3
import uuid

from trigger import fields

RESERVE = 64 * 1024 * 1024
MAX_PAGES = 4096


def space(path):
    if shutil.disk_usage(path.parent).free < RESERVE:
        raise OSError("Recorder stopped at 64 MiB disk reserve")


class Journal:
    def __init__(self, path, metadata, limit):
        if not 8 <= limit <= 16384:
            raise ValueError("Use a retention window of 8 to 16384 events")
        self.path = Path(path)
        space(self.path)
        self.path.touch(exist_ok=False)
        self.db = sqlite3.connect(self.path)
        self.limit = limit
        self.total = 0
        self.counts = Counter()
        try:
            self.db.executescript(f"""
                PRAGMA page_size=4096;
                PRAGMA journal_mode=DELETE;
                PRAGMA synchronous=FULL;
                PRAGMA max_page_count={MAX_PAGES};
                CREATE TABLE capture(metadata TEXT, status TEXT, counts TEXT, total INTEGER);
                CREATE TABLE events(id INTEGER PRIMARY KEY, payload TEXT NOT NULL);
            """)
            meta = dict(metadata, session=uuid.uuid4().hex, limit=limit, protocol="trigger-v1",
                        boot_id=None, measurements="firmware-simulated")
            with self.db:
                self.db.execute("INSERT INTO capture VALUES (?, 'open', '{}', 0)", (json.dumps(meta),))
        except BaseException:
            self.close()
            raise

    def append(self, events, status="open"):
        if not events and status == "open":
            return
        space(self.path)
        total = self.total + len(events)
        counts = self.counts.copy()
        with self.db:
            self.db.execute("DELETE FROM events WHERE id<=?", (total - self.limit,))
            for i, event in enumerate(events, self.total + 1):
                counts[event["kind"]] += event["amount"]
                if i > total - self.limit:
                    self.db.execute("INSERT INTO events VALUES (?,?)", (i, json.dumps(event)))
            self.db.execute("UPDATE capture SET counts=?,total=?,status=?",
                            (json.dumps(counts), total, status))
        self.counts, self.total = counts, total

    def close(self):
        self.db.close()


def read(path):
    # Opening a hot rollback journal may require SQLite's normal recovery write.
    with closing(sqlite3.connect(Path(path).resolve().as_uri() + "?mode=rw", uri=True)) as db:
        db.execute("PRAGMA query_only=ON")
        db.execute("BEGIN")
        if db.execute("PRAGMA quick_check").fetchone() != ("ok",):
            raise ValueError("Damaged capture")
        meta, status, counts, total = db.execute("SELECT * FROM capture").fetchone()
        meta, counts = json.loads(meta), json.loads(counts)
        if meta["protocol"] != "trigger-v1" or not 8 <= meta["limit"] <= 16384:
            raise ValueError("Unsupported capture")
        events = []
        for index, data in db.execute("SELECT id,payload FROM events ORDER BY id LIMIT 16385"):
            if index != max(0, total - meta["limit"]) + len(events) + 1:
                raise ValueError("Broken event index")
            event = json.loads(data)
            if event["packet"]:
                event.update(fields(bytes.fromhex(event["packet"])))
            events.append(event)
        if len(events) != min(total, meta["limit"]):
            raise ValueError("Incomplete recording")
    digest = hashlib.sha256(json.dumps(events, sort_keys=True).encode()).hexdigest()
    return dict(metadata=meta, status=status, counts=counts, total=total, digest=digest,
                evicted=total - len(events), events=events)


def recovery_window(capture):
    """Only a complete, clean post-reconnect segment can supply a precedent."""
    if capture["status"] != "closed" or capture["evicted"]:
        return None
    events = capture["events"]
    lost = [i for i, event in enumerate(events) if event["kind"] == "disconnect"]
    if len(lost) != 1 or not any(e["kind"] == "ready" for e in events[:lost[0]]):
        return None
    tail = events[lost[0]+1:]
    if not tail or tail[0]["kind"] != "reconnected" or tail[-1]["kind"] != "closed":
        return None
    pos = 1
    while pos < len(tail) and tail[pos]["kind"] == "discarded-bytes":
        pos += 1
    stable = [e for e in tail[pos:-1] if e["kind"] != "tick-wrap"]
    if len(stable) < 3 or stable[0]["kind"] != "warmup" or stable[0]["segment"] != tail[0]["segment"]:
        return None
    for prev, current in zip(stable, stable[1:]):
        if (current["kind"] != "ready" or current["segment"] != tail[0]["segment"]
                or current["seq"] != (prev["seq"]+1) % 2**32):
            return None
    return len(stable)-1


def summary(capture):
    result = {k: v for k, v in capture.items() if k != "events"}
    counts = result["counts"]
    result["valid"] = sum(counts.get(k, 0) for k in ("ready", "warmup", "duplicate", "stale-or-reset"))
    ready = [e for e in capture["events"] if e["kind"] == "ready"]
    result["retained_ready"] = len(ready)
    # Keep historical outbox receipts byte-compatible.
    if result["metadata"].get("recovery_version") == 1 and counts.get("disconnect"):
        result["resumed_ready"] = recovery_window(capture)
    if ready and result["metadata"].get("recorder_boot"):
        result["recorder_range_ns"] = [ready[0]["host_ns"], ready[-1]["host_ns"]]
        events = capture["events"]
        result["wall_jumps"] = sum(
            abs((b["utc_ns"] - a["utc_ns"]) - (b["host_ns"] - a["host_ns"])) > 1_000_000_000
            for a, b in zip(events, events[1:]))
    if ready:
        intervals = sorted(e["interval_ns"] / 1e6 for e in ready)
        skew = sorted(abs(e["interval_ns"] / 1e6 - e["device_delta_ms"]) for e in ready)
        p95 = (len(ready) * 95 - 1) // 100
        result.update(first_seq=ready[0]["seq"], last_seq=ready[-1]["seq"],
                      interval_median_ms=round(intervals[len(ready)//2], 3),
                      interval_p95_ms=round(intervals[p95], 3),
                      absolute_delta_difference_p95_ms=round(skew[p95], 3))
    return result


def write_mcap(capture, path):
    from mcap.writer import Writer
    schema = {"type": "object", "properties": {
        "kind": {"type": "string"}, "host_ns": {"type": "string"},
        "utc_ns": {"type": "string"}, "seq": {"type": "integer"},
        "tick16_ms": {"type": "integer"}, "segment": {"type": "integer"}}}
    with path.open("xb") as output:
        writer = Writer(output)
        writer.start()
        schema_id = writer.register_schema("memorix.edge.Trigger", "jsonschema", json.dumps(schema).encode())
        channel = writer.register_channel("/memorix/edge", "json", schema_id)
        writer.add_metadata("memorix.capture", {"summary": json.dumps(summary(capture))})
        for i, event in enumerate(capture["events"], capture["evicted"] + 1):
            # There is no synchronized device UTC or ROS header in v1.
            stamp = event["utc_ns"]
            payload = dict(event, host_ns=str(event["host_ns"]), utc_ns=str(stamp))
            writer.add_message(channel, log_time=stamp, publish_time=stamp, sequence=i,
                               data=json.dumps(payload).encode())
        writer.finish()


def export(capture, directory):
    directory.mkdir(exist_ok=False)
    with (directory / "events.jsonl").open("x", encoding="utf8") as log, \
            (directory / "packets.bin").open("xb") as binary, \
            (directory / "triggers.txt").open("x", encoding="ascii") as ids:
        for event in capture["events"]:
            log.write(json.dumps(event) + "\n")
            if event["packet"]:
                binary.write(bytes.fromhex(event["packet"]))
            if event["kind"] == "ready":
                ids.write(str(event["seq"]) + "\n")
    windows = []
    for i, event in enumerate(capture["events"]):
        if event["kind"] in ("connected", "ready", "warmup", "closed", "tick-wrap", "seq-wrap"):
            continue
        position = capture["evicted"] + i + 1
        windows.append(dict(kind=event["kind"], line=i + 1, event=position,
                            start=max(1, i - 2), end=min(i + 4, len(capture["events"]))))
    (directory / "incidents.json").write_text(json.dumps(windows, indent=2), encoding="utf8")
    (directory / "summary.json").write_text(json.dumps(summary(capture), indent=2), encoding="utf8")
