"""Offline transport and recovery tests. Only an isolated SDK directory is written."""
import json
import socket
import socketserver
import subprocess
import sys
import time
from threading import Thread
from types import SimpleNamespace
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, call, patch

from soak import packet
from board import acknowledge, offer
from capture import Journal, Monitor, LinkLost, record
from pull import pull, recover, retry_remote


class Outbox(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name)
        self.memory = self.base / "memory"
        self.box = self.base / "outbox"
        self.box.mkdir()
        (self.base / "delivered").mkdir()
        self.path = self.box / "bench-01.db"
        self.record(self.path)

    def record(self, path, status="closed", device="station-3"):
        j = Journal(path, dict(device=device, environment="lab", source="fixture",
                              profile="trigger20", firmware="fixture", calibration="fixture"), 16)
        try:
            monitor = Monitor()
            for i in range(3):
                j.append(monitor.observe(packet(i, i * 700), 1 + i * 700000000, 100 + i * 700000000))
            j.append([], status)
        finally:
            j.close()

    def request(self, action, *args):
        if action == "offer":
            return offer(self.base, *args)
        self.assertEqual(action, "ack")
        acknowledge(self.base, *args)
        return {"archived": args[0]}

    def test_only_matching_closed_reports_cross_the_wire(self):
        self.record(self.box / "another.db", device="other")
        self.record(self.box / "open.db", "open")
        (self.box / "broken.db").write_bytes(b"bad sqlite")
        data = self.request("offer", "station-3", "lab")
        self.assertEqual(len(data["records"]), 1)
        self.assertEqual(data["unfinished_or_invalid"], ["broken.db", "open.db"])
        self.assertNotIn("packet", json.dumps(data))
        self.assertEqual(self.request("offer", "station-3", "elsewhere")["records"], [])

    def test_refuses_changes_and_archive_collision(self):
        receipt = self.request("offer", "station-3", "lab")["records"][0]["receipt"]
        with self.assertRaises(ValueError):
            acknowledge(self.base, "../bench-01.db", receipt)
        with self.assertRaises(ValueError):
            acknowledge(self.base, self.path.name, "0" * 64)
        dst = self.base / "delivered" / self.path.name
        dst.write_bytes(b"previous")
        with self.assertRaises(FileExistsError):
            acknowledge(self.base, self.path.name, receipt)
        self.assertEqual(dst.read_bytes(), b"previous")
        self.assertTrue(self.path.exists())

    def test_bad_receipt_never_reaches_sdk(self):
        data = self.request("offer", "station-3", "lab")
        data["records"][0]["report"]["valid"] += 1
        save = Mock()
        with self.assertRaises(ValueError):
            pull(lambda *args: data, "station-3", "lab", self.memory, save=save)
        save.assert_not_called()

    def test_failed_save_leaves_batch_on_board(self):
        with self.assertRaises(OSError):
            pull(self.request, "station-3", "lab", self.memory, save=Mock(side_effect=OSError))
        self.assertTrue(self.path.exists())

    def test_bounded_pages_and_skipped_files(self):
        for n in range(16):
            self.record(self.box / f"extra-{n}.db")
        self.record(self.box / "active.db","open")
        save = Mock(return_value={"id":1})
        with self.assertRaises(ValueError):
            recover(self.request,"station-3","lab",self.memory,33,save=save)
        part = recover(self.request,"station-3","lab",self.memory,1,save=save)
        self.assertTrue(part["may_have_more"])
        self.assertEqual(len(part["delivered"]),8)
        rest = recover(self.request,"station-3","lab",self.memory,4,save=save)
        self.assertEqual((rest["pages"],len(rest["delivered"]),save.call_count),(2,9,17))
        self.assertFalse(rest["may_have_more"])
        self.assertEqual(rest["unfinished_or_invalid"],["active.db"])

    @patch("station_clock.boot_id",return_value="same")
    @patch("board.boot_id",return_value="same")
    def test_exhausted_serial_can_transfer_partial_on_same_boot(self,*_):
        port = Mock(in_waiting=0)
        port.read.side_effect=[packet(1,0), b"", OSError("lost")]
        args=SimpleNamespace(command="capture",path=self.box/"abrupt.db",limit=16,
                             device="station-3",environment="lab",port="fake",seconds=10,reconnects=0,
                             profile="trigger20",firmware="fixture",calibration="fixture")
        with patch.dict(sys.modules,{"serial":SimpleNamespace(SerialException=OSError)}), \
                patch("capture.connect",return_value=(port,("s","l"))), \
                patch("station_clock.saved_anchor",return_value=None),self.assertRaises(LinkLost):
            record(args)
        self.assertTrue(port.close.called)
        self.record(self.box/"invalid.db","disconnected")
        result=pull(self.request,"station-3","lab",self.memory)
        self.assertEqual(result["unfinished_or_invalid"],["invalid.db"])
        first=result["delivered"][0]
        self.assertEqual((first["status"],first["valid"]),("interrupted",1))
        self.assertEqual(first["memory"]["warnings"],["disconnect","interrupted"])

    def test_loopback_disconnect_before_and_after_archive(self):
        # Only transport is substituted. Exercise real TCP EOFs, SQLite, SDK and receipt validation.
        drops = ["offer","before","after"]
        class Endpoint(socketserver.StreamRequestHandler):
            def handle(handler):
                handler.connection.settimeout(5)
                cmd=json.loads(handler.rfile.readline(1024))
                if drops and (drops[0]==cmd[0] or (cmd[0]=="ack" and drops[0]=="before")):
                    drops.pop(0)
                    return
                response=self.request(*cmd)
                if drops and cmd[0]=="ack" and drops[0]=="after":
                    drops.pop(0)
                    return
                handler.wfile.write(json.dumps(response).encode()+b"\n")

        with socketserver.TCPServer(("127.0.0.1",0),Endpoint) as server:
            thread=Thread(target=server.serve_forever,args=(0.05,))
            thread.start()
            def exchange(address,*cmd):
                with socket.create_connection(address,timeout=5) as sock:
                    sock.sendall(json.dumps(cmd).encode()+b"\n")
                    with sock.makefile("rb") as f:
                        reply=f.readline()
                if not reply:
                    raise subprocess.CalledProcessError(255,"transport")
                return json.loads(reply)
            try:
                # Patching time.sleep globally also counts subprocess timeout polling.
                wait = Mock()
                with patch("pull.remote", side_effect=exchange), patch("pull.time", wraps=time) as clock:
                    clock.sleep = wait
                    self.assertIsNot(time.sleep, wait)
                    result=recover(lambda *cmd:retry_remote(server.server_address,*cmd),
                                   "station-3","lab",self.memory,2)
                    self.assertEqual(wait.call_count,3)
                    self.assertEqual(wait.call_args_list, [call(1), call(1), call(2)])
            finally:
                server.shutdown()
                thread.join()
        self.assertFalse(drops)
        self.assertEqual(len(result["delivered"]),1)
        self.assertTrue(result["delivered"][0]["memory"]["inserted"])
        self.assertFalse(self.path.exists())
        self.assertTrue((self.base/"delivered"/self.path.name).is_file())

    def test_clock_warning_is_not_part_of_the_receipt(self):
        data = self.request("offer", "station-3", "lab")
        data["health"]["utc_ns"] = 0
        with patch("pull.time.time_ns", return_value=10**12):
            result = pull(lambda action, *args: data if action == "offer" else self.request(action, *args),
                          "station-3", "lab", self.memory, save=Mock(return_value={"id": 1}))
        self.assertTrue(result["health"]["check_clock"])
        self.assertFalse(self.path.exists())

    def test_lost_ack_is_idempotent_with_sdk(self):
        def lost(action, *args):
            if action == "ack":
                raise ConnectionError("lost ack")
            return self.request(action, *args)

        with self.assertRaises(ConnectionError):
            pull(lost, "station-3", "lab", self.memory)
        self.assertTrue(self.path.exists())
        result = pull(self.request, "station-3", "lab", self.memory)
        self.assertFalse(result["delivered"][0]["memory"]["inserted"])
        self.assertTrue((self.base / "delivered" / self.path.name).is_file())
        self.assertFalse(pull(self.request, "station-3", "lab", self.memory)["delivered"])

    @patch("station_clock.boot_id",return_value="after")
    @patch("board.boot_id",return_value="after")
    def test_interrupted_sdk_evidence_is_separate(self, *_):
        j = Journal(self.box / "abrupt.db", dict(device="station-3",environment="lab",source="usb",
                    recorder_boot="before",profile="trigger20",firmware="fixture",calibration="fixture"),16)
        try:
            j.append(Monitor().observe(packet(1,700),700000000,1000000000))
        finally:
            j.close()
        result = pull(self.request,"station-3","lab",self.memory)
        partial,complete = result["delivered"]
        self.assertEqual(partial["status"],"interrupted")
        self.assertEqual(partial["timing"]["state"],"different-boot")
        self.assertEqual(partial["memory"]["warnings"],["interrupted"])
        self.assertFalse(partial["memory"]["related"])
        self.assertNotEqual(partial["memory"]["id"], complete["memory"]["id"])


if __name__ == "__main__":
    unittest.main()
