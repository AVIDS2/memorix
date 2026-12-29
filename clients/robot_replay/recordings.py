"""Read the found34 ColorArrangement profile. No robot, model or network access."""
import base64
import hashlib
import json
import math
import re
from pathlib import Path

TASK = "G1_Dex1_ColorArrangement"
CAMERA = "observation.images.cam_left_high"
SIGNS = ("PRE_CONTACT", "CONTACT_VERIFIED", "PLACE_AND_RELEASE")
MAX_STEPS = 20_000
MAX_BYTES = 64 * 1024 * 1024


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digest(value):
    data = json.dumps(value, sort_keys=True, allow_nan=False, separators=(",", ":"))
    return hashlib.sha256(data.encode()).hexdigest()


def file_in(root, name):
    path = (root / name).resolve()
    require(path.is_relative_to(root.resolve()), "Path outside dataset")
    require(path.is_file() and 0 < path.stat().st_size <= MAX_BYTES, f"Missing or oversized {name}")
    return path


def manifest(root):
    doc = json.loads(file_in(root, "episodes_manifest.json").read_bytes())
    entries = doc["episodes"]
    require(doc["task"] == TASK and 0 < len(entries) <= 256, "Unsupported task or dataset size")
    seen = set()
    for item in entries:
        key = item["episode_id"]
        require(re.fullmatch(r"\d{8}T\d{6}Z-ep\d{4}", key) and key not in seen, "Invalid/duplicate episode")
        seen.add(key)
        require(item["task"] == TASK and type(item["steps"]) is int and 0 < item["steps"] <= MAX_STEPS,
                f"{key}: task/step count")
    return sorted(entries, key=lambda item: item["started_utc"])


def read_mcap(path, frames):
    from mcap.reader import NonSeekingReader
    rows, images, clocks, stamps = [], {}, {}, []
    frame_hashes = {}
    budget = MAX_BYTES
    with path.open("rb") as f:
        reader = NonSeekingReader(f, validate_crcs=True, record_size_limit=MAX_BYTES)
        for _, channel, msg in reader.iter_messages(log_time_order=False):
            budget -= len(msg.data)
            require(budget >= 0 and len(msg.data) <= 1_048_576, "MCAP message budget exceeded")
            if channel.topic not in ("/brain/flight", "/cam_left_high", "/clock"):
                continue
            require(channel.message_encoding == "json", "Expected found34 JSON channels")
            data = json.loads(msg.data)
            if channel.topic == "/brain/flight":
                rows.append(data)
                stamps.append((msg.log_time, msg.publish_time))
                require(len(rows) <= MAX_STEPS, "Too many MCAP steps")
            else:
                step = data["step"]
                target = clocks if channel.topic == "/clock" else images
                require(type(step) is int and 0 <= step < MAX_STEPS and step not in target,
                        "Invalid or duplicate MCAP side channel")
                if target is clocks:
                    clocks[step] = data["t_ms"]
                else:
                    png = base64.b64decode(data["png_b64"], validate=True)
                    require(png.startswith(b"\x89PNG\r\n\x1a\n") and len(png) >= 24 and
                            png[16:24] == b"\0\0\0\x80\0\0\0\x80", "Expected 128x128 PNG")
                    images[step] = (data["file"].removeprefix("frames/"), msg.log_time, msg.publish_time)
                    frame_hashes[step] = hashlib.sha256(png).hexdigest()
                    if frames is not None:
                        frames[step] = data["png_b64"]
    # The released recordings omit /clock even though the exporter now writes it.
    require(not clocks or clocks == {r["t"]: r["ms"] for r in rows}, "MCAP clock mismatch")
    require(images == {r["t"]: (r["frames"][CAMERA], *stamp)
                       for r, stamp in zip(rows, stamps) if CAMERA in r["frames"]},
            "MCAP frame mismatch")
    for r, (log, published) in zip(rows, stamps):
        require(log == published == int(float(r["ms"]) * 1e6), "MCAP flight timestamp mismatch")
    return rows, digest(sorted(frame_hashes.items()))


def read_episode(root, item, source, frames=None):
    rel = Path("episodes") / item["episode_id"]
    rows, frame_digest = None, None
    if source in ("jsonl", "both"):
        with file_in(root, rel / "flight.jsonl").open(encoding="utf8") as f:
            header = json.loads(f.readline())
            for field in ("task", "steps", "started_utc"):
                require(header[field] == item[field], f"Header mismatch: {field}")
            rows = []
            for line in f:
                require(len(rows) < item["steps"], "Excess rows")
                rows.append(json.loads(line))
    if source in ("mcap", "both"):
        binary, frame_digest = read_mcap(file_in(root, rel / "episode.mcap"), frames)
        require(rows is None or digest(rows) == digest(binary), "MCAP and JSONL disagree")
        rows = binary
    require(rows and len(rows) == item["steps"], "Incomplete episode")
    return rows, frame_digest


def check_parquet(path, index, rows):
    """Cross-check one converted LeRobot episode. It cannot attest to scores or grasps."""
    import pyarrow.parquet as pq
    columns = ["episode_index", "frame_index", "timestamp", "observation.state",
               "action", "observation.brain_phase"]
    seen = 0
    last = -1
    with pq.ParquetFile(path) as table:
        for batch in table.iter_batches(batch_size=512, columns=columns):
            for data in batch.to_pylist():
                if data["episode_index"] != index:
                    continue
                require(seen < len(rows) and data["frame_index"] == seen, "Parquet frame index")
                row = rows[seen]
                phase = data["observation.brain_phase"]
                require(phase in (row["ph"], [row["ph"]]), "Parquet phase")
                stamp = data["timestamp"]
                require(math.isfinite(stamp) and stamp > last, "Parquet timestamp")
                last = stamp
                for name, key in (("observation.state", "s16"), ("action", "a0")):
                    a, b = data[name], row[key]
                    require(len(a) == len(b) == 16 and all(
                        math.isclose(x, y, rel_tol=1e-5, abs_tol=1e-6) for x, y in zip(a, b)),
                        f"Parquet {name} at {seen}")
                seen += 1
    require(seen == len(rows), "Missing LeRobot episode or frames")
    return seen
