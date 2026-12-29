"""Hardware-free transport, recovery and installed SDK integration checks."""
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest

from soak import packet
import capture
from journal import Journal, read, summary, export, recovery_window
from trigger import Monitor, crc16, fields


def observe(monitor, data, ms, wall=None, boundary=None):
    return monitor.observe(data, ms * 1000000, (ms if wall is None else wall) * 1000000, boundary)


class Transport(unittest.TestCase):
    def test_requires_unbroken_recovery_evidence(self):
        m = Monitor()
        events = []
        for i,step in enumerate(["connected", 1, 2, "disconnect", "reconnected", 4, 5, 6, "closed"]):
            events += observe(m, b"" if isinstance(step, str) else packet(step, i*700), i*700,
                              boundary=step if isinstance(step, str) else None)
        for event in events:
            if event["packet"]:
                event.update(fields(bytes.fromhex(event["packet"])))
        data = dict(status="closed", evicted=0, events=events)
        self.assertEqual(recovery_window(data), 2)
        self.assertIsNone(recovery_window(dict(data, evicted=1)))
        self.assertIsNone(recovery_window(dict(data, status="interrupted")))
        events.insert(-2, dict(kind="discarded-bytes"))
        self.assertIsNone(recovery_window(data))

    def test_transport_precedent_and_later_counterexample(self):
        with tempfile.TemporaryDirectory() as tmp:
            def ingest(index, ok, boot="boot1", profile="bench", stamp=None):
                meta = dict(source="usb",device="station3",environment="test",profile=profile,
                            firmware="unknown",calibration="unknown",protocol="trigger-v1",recovery_version=1,
                            recorder_boot=boot,session=f"{index:032x}")
                start = (stamp or index)*100
                data = dict(metadata=meta,counts={"disconnect":1,"reconnected":1},digest=f"{index:064x}",
                            valid=6,retained_ready=4,evicted=0,status="closed",resumed_ready=2 if ok else None,
                            recorder_range_ns=[start,start+50])
                return capture.publish(data,Path(tmp))
            first = ingest(1,True)
            self.assertNotIn("diagnostic",ingest(2,False,boot="boot2"))
            self.assertNotIn("diagnostic",ingest(3,False,profile="other"))
            self.assertEqual(ingest(5,False)["diagnostic"]["sourceId"],first["id"])
            ingest(6,True,stamp=4)
            self.assertNotIn("diagnostic",ingest(7,False))

    def test_ambiguous_or_stalled_device_clock_breaks_sync(self):
        for delta in (0, 32768, 65535):
            with self.subTest(delta=delta):
                m = Monitor()
                observe(m, packet(1, 200), 0)
                observe(m, packet(2, 900), 700)
                bad = observe(m, packet(3, 900 + delta), 1400)
                self.assertEqual([x["kind"] for x in bad], ["clock-discontinuity", "warmup"])
                self.assertEqual(m.segment, 1)
                good = observe(m, packet(4, 1600 + delta), 2100)
                self.assertEqual(good[-1]["kind"], "ready")
                self.assertEqual(good[-1]["segment"], 1)

    def test_reconnect_requires_known_location(self):
        info = SimpleNamespace(device="tty", vid=0x303a, pid=0x1001, serial_number="same", location=None)
        ports = SimpleNamespace(comports=lambda: [info])
        with patch.dict(sys.modules, {"serial": SimpleNamespace(Serial=lambda **kw: self.fail("opened")),
                                      "serial.tools": SimpleNamespace(list_ports=ports),
                                      "serial.tools.list_ports": ports}):
            with self.assertRaises(ValueError):
                capture.connect("tty", ("same", None))

    def test_fragment_noise_crc_and_coalescing(self):
        self.assertEqual(crc16(b"123456789"), 0x4b37)
        for cut in range(21):
            m = Monitor()
            first = packet(41, 20)
            damaged = bytearray(packet(42, 30))
            damaged[11] ^= 1
            observe(m, b"noise" + first[:cut], 0)
            observe(m, first[cut:] + damaged + packet(99, 100, 0), 10)
            events = observe(m, packet(42, 720) + packet(43, 740), 710)
            self.assertEqual((m.counts["crc-error"], m.counts["invalid-lane"]), (1, 1))
            self.assertEqual([fields(bytes.fromhex(e["packet"]))["seq"] for e in events if e["kind"] == "ready"],
                             [42, 43])
            self.assertLess(len(m.buffer), 20)

    def test_counter_wrap_gap_duplicate_and_backlog(self):
        m = Monitor()
        for t, (s, tick) in enumerate([(0xffffffff, 65534), (0, 50), (0, 50), (1, 200),
                                        (4, 400), (3, 340), (5, 600)]):
            observe(m, packet(s, tick), [0, 1, 2, 180, 400, 450, 600][t])
        for k in ("tick-wrap", "seq-wrap", "duplicate", "stale-or-reset"):
            self.assertEqual(m.counts[k], 1)
        self.assertEqual((m.counts["ready"], m.counts["missing-ids"]), (2, 2))

    def test_time_domains_and_timeout(self):
        m = Monitor()
        observe(m, packet(99, 4000), 0, 4000)
        observe(m, packet(100, 600), 800, 3000)
        self.assertEqual(m.counts["clock-discontinuity"], 1)
        self.assertEqual(m.counts["wall-rollback"], 1)
        observe(m, packet(1, 800), 1600)
        observe(m, b"", 4200)
        observe(m, b"", 4500)
        self.assertEqual(m.counts["silence"], 1)
        observe(m, packet(2, 3000), 4600)
        observe(m, packet(3, 3700), 5300)
        self.assertEqual(m.counts["ready"], 1)
        with self.assertRaises(ValueError):
            observe(m, b"", 50)

    def test_disconnect_breaks_fragment_and_sequence(self):
        m = Monitor()
        observe(m, packet(1, 0) + packet(2, 500)[:9], 0)
        observe(m, b"", 10, boundary="disconnect")
        observe(m, b"", 20, boundary="reconnected")
        observe(m, packet(2, 500)[9:] + packet(1, 0), 600)
        observe(m, packet(2, 700), 1300)
        self.assertEqual(m.counts["partial-bytes"], 9)
        self.assertEqual((m.counts["warmup"], m.counts["ready"]), (2, 1))

    def test_usb_binding(self):
        info = SimpleNamespace(device="tty", vid=0x303a, pid=0x1001, serial_number="same", location="usb")
        ports = SimpleNamespace(comports=lambda: [info])
        serial = SimpleNamespace(Serial=lambda **kw: SimpleNamespace(open=lambda: None))
        with patch.dict(sys.modules, {"serial": serial, "serial.tools": SimpleNamespace(list_ports=ports),
                                      "serial.tools.list_ports": ports}):
            stream, key = capture.connect("tty", None)
            self.assertFalse(stream.rts or stream.dtr)
            info.serial_number = "changed"
            with self.assertRaises(ValueError):
                capture.connect("tty", key)
            info.vid = 0
            with self.assertRaises(ValueError):
                capture.connect("tty", None)

    def test_reconnect_releases_both_streams(self):
        class Port:
            in_waiting = 0
            closed = False

            def read(self, n):
                raise OSError("disconnected")

            def close(self):
                self.closed = True

        a, b = Port(), Port()
        m = Monitor()
        with patch.dict(sys.modules, {"serial": SimpleNamespace(SerialException=OSError)}), \
                patch.object(capture, "connect", side_effect=[(a, ("s", "l")), (b, ("s", "l"))]), \
                patch.object(capture.time, "sleep"):
            with self.assertRaises(OSError):
                capture.listen(SimpleNamespace(port="test", seconds=2, reconnects=1), [], m)
        self.assertTrue(a.closed and b.closed)
        self.assertEqual((m.counts["disconnect"], m.counts["reconnected"]), (2, 1))


class Recording(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.path = self.root / "events.db"

    def test_export_incident_context_and_corrupted_packet(self):
        m = Monitor()
        j = Journal(self.path, {}, 8)
        try:
            for i, s in enumerate([9, 10, 10, 11]):
                j.append(observe(m, packet(s, i * 700), i * 700))
        finally:
            j.close()
        output = self.root / "review"
        export(read(self.path), output)
        incidents = json.loads((output / "incidents.json").read_bytes())
        self.assertEqual(incidents, [dict(kind="duplicate", line=3, event=3, start=1, end=4)])
        self.assertEqual((output / "triggers.txt").read_text().splitlines(), ["10", "11"])
        with self.assertRaises(FileExistsError):
            export(read(self.path), output)
        db = sqlite3.connect(self.path)
        try:
            with db:
                row = json.loads(db.execute("SELECT payload FROM events WHERE id=1").fetchone()[0])
                row["packet"] = "00" * 20
                db.execute("UPDATE events SET payload=? WHERE id=1", (json.dumps(row),))
        finally:
            db.close()
        with self.assertRaisesRegex(ValueError, "Invalid trigger"):
            read(self.path)

    def test_quota_and_low_space(self):
        j = Journal(self.path, {}, 8)
        m = Monitor()
        try:
            for i in range(40):
                j.append(observe(m, packet(i, i*700), i*700))
            with patch("journal.shutil.disk_usage", return_value=SimpleNamespace(free=0)):
                with self.assertRaises(OSError):
                    j.append(observe(m, packet(40, 28000), 28000))
        finally:
            j.close()
        report = summary(read(self.path))
        self.assertEqual((report["valid"], report["evicted"], report["retained_ready"]), (40, 32, 8))
        self.assertEqual(report["status"], "open")
        with self.assertRaises(FileExistsError):
            Journal(self.path, {}, 8)

    def test_uncommitted_tail_after_process_exit(self):
        cmd = """
from journal import Journal
from trigger import Monitor
import os,sys
j=Journal(sys.argv[1],{},8)
j.append(Monitor().observe(b'',1,1,'connected'))
j.db.execute('DELETE FROM events')
os._exit(8)
"""
        result = subprocess.run([sys.executable, "-B", "-c", cmd, str(self.path)],
                                cwd=Path(capture.__file__).parent, timeout=10)
        self.assertEqual(result.returncode, 8)
        r = read(self.path)
        self.assertEqual((r["status"], r["events"][0]["kind"]), ("open", "connected"))

    def test_sqlite_full_rolls_back(self):
        j = Journal(self.path, {}, 4096)
        try:
            m = Monitor()
            j.append(observe(m, packet(1, 1), 1))
            limit = j.db.execute("PRAGMA page_count").fetchone()[0]
            j.db.execute(f"PRAGMA max_page_count={limit}")
            with self.assertRaises(sqlite3.OperationalError):
                j.append([observe(m, packet(i, i*200), i*200)[0] for i in range(2, 100)])
        finally:
            j.close()
        self.assertEqual(read(self.path)["total"], 1)

    def test_offline_to_sdk_and_profile_isolation(self):
        wire = self.root / "input.jsonl"
        wire.write_text("\n".join(json.dumps([i*700000000, i*700000000, packet(s, i*700).hex()])
                                  for i, s in enumerate([0, 1, 1, 3, 4])))
        def run(*args):
            result = subprocess.run([sys.executable, "-B", capture.__file__, *map(str, args)],
                                    capture_output=True, text=True, timeout=45)
            self.assertEqual(result.returncode, 0, result.stderr)
            return json.loads(result.stdout)
        def ingest(name, calibration="a", environment="test"):
            path = self.root / name
            run("import", path, "--input", wire, "--device", "x", "--environment", environment,
                "--profile", "v1", "--firmware", "sim", "--calibration", calibration)
            return run("inspect", path, "--memory", self.root / "memory")["memory"]
        first = ingest("one")
        again = run("inspect", self.root / "one", "--memory", self.root / "memory")["memory"]
        self.assertEqual(first["id"], again["id"])
        self.assertFalse(again["inserted"])
        self.assertEqual(first["warnings"], ["missing-ids", "duplicate"])
        self.assertEqual(ingest("two")["related"], [first["id"]])
        self.assertEqual(ingest("three", "b")["related"], [])
        self.assertEqual(ingest("four", environment="other")["related"], [])


if __name__ == "__main__":
    unittest.main()
