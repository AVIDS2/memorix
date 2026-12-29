"""Accelerated 24-hour protocol/retention simulation. No serial port is opened."""
from pathlib import Path
import sys
import tempfile
import struct

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "clients" / "edge_capture"))
from journal import Journal, read, summary
from trigger import Monitor, crc16


def packet(seq, tick, lane=1):
    body = struct.pack("<3sBIIIH", b"\xaa\x55\x01", lane, seq, 8000, 1337, tick & 65535)
    return body + struct.pack("<H", crc16(body))


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="edge-soak-") as tmp:
        path = Path(tmp) / "sim.db"
        j = Journal(path, {"source": "fixture"}, 4096)
        monitor = Monitor()
        pending = []
        try:
            for i, ms in enumerate(range(0, 86400000, 700)):
                pending.extend(monitor.observe(packet(i, ms), ms*1000000, ms*1000000))
                if len(pending) >= 128:
                    j.append(pending)
                    pending.clear()
            j.append(pending, "closed")
        finally:
            j.close()
        r = summary(read(path))
        if (r["valid"] != i + 1 or r["counts"] != {"ready": i, "warmup": 1, "tick-wrap": ms//65536}
                or r["total"] - r["evicted"] != 4096 or r["last_seq"] != i
                or path.stat().st_size > 16777216):
            raise AssertionError(r)
        print("SIMULATED:", r["counts"], "evicted:", r["evicted"], "bytes:", path.stat().st_size)
