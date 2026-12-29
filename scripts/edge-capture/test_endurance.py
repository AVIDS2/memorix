"""Linux-only, no hardware. Run in the deployment's own environment."""
import multiprocessing
import os
import socket
import sys
from pathlib import Path
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

if sys.platform == "linux":
    import endurance as e
from soak import packet


def simulate(root, lock):
    def feed(args, writer, monitor, expected):
        assert expected == ("board", "slot")
        now = time.perf_counter_ns()
        writer.append(monitor.observe(b"", now, now, "connected"))
        for i in range(300):
            now = time.perf_counter_ns()
            writer.append(monitor.observe(packet(i, i*40), now, now))
            time.sleep(.04)

    with patch.object(e, "identify", return_value=[("pty", ("board","slot"), "unit")]), \
         patch.object(e, "available", return_value=True), patch("live_soak.listen", side_effect=feed):
        e.supervise(root, lock, idle=0)


@unittest.skipUnless(sys.platform == "linux", "Requires Linux flock and /proc/locks")
class Restart(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.lock = self.root/"shared.lock"
        e.checkpoint(self.root/"job.json", dict(seconds=5,device="unit"))

    def spawn(self, n):
        p = multiprocessing.Process(target=simulate,args=(self.root,self.lock))
        p.start()
        self.addCleanup(p.join, 2)
        self.addCleanup(p.terminate)
        for _ in range(100):
            if e.read(self.root/f"attempt-{n:02d}"/"status.json").get("state") == "running":
                return p
            time.sleep(.04)
        self.fail("worker did not checkpoint")

    def test_crash_and_yield(self):
        p = self.spawn(1)
        p.kill()
        p.join(3)
        self.assertEqual(e.status(self.root)["state"],"inactive")
        p = self.spawn(2)
        self.assertEqual(e.status(self.root)["attempts"][0]["interruption"],"worker-exit")
        start = time.monotonic()
        subprocess.run(["flock","-w","3",str(self.lock),"true"], check=True)
        delay = time.monotonic()-start
        print("waiter_delay_s",round(delay,3))
        self.assertLess(delay,2)
        (self.root/"STOP").touch()
        p.join(4)
        self.assertEqual(p.exitcode,0)
        status = e.status(self.root)
        self.assertEqual(status["state"],"stopped")
        self.assertEqual(status["attempts"][1]["state"],"yielded")
        e.supervise(self.root,self.lock,0)
        self.assertEqual(e.status(self.root),status)

    def test_reboot_does_not_carry_time(self):
        for i in range(1,4):
            folder = self.root/f"attempt-{i:02d}"
            folder.mkdir()
            e.checkpoint(folder/"status.json", dict(state="running",boot="previous",elapsed_s=71394))
        e.supervise(self.root,self.lock,0)
        result = e.status(self.root)
        self.assertEqual(result["state"],"exhausted")
        self.assertTrue(all(x["interruption"]=="reboot" for x in result["attempts"]))

    def test_terminal_checkpoint_survives_crash_before_done(self):
        folder = self.root/"attempt-01"
        folder.mkdir()
        e.checkpoint(folder/"status.json",dict(state="review",boot="previous"))
        e.supervise(self.root,self.lock,0)
        self.assertEqual(e.status(self.root)["state"],"review")

    def test_occupied_lock_and_wrong_device_never_open(self):
        with e.acquire(self.lock):
            self.assertIsNone(e.acquire(self.lock))
        def wrong():
            (self.root/"STOP").touch()
            return [("pty", ("other","slot"), "other")]
        with patch.object(e,"identify",side_effect=wrong), patch.object(e,"run") as start:
            e.supervise(self.root,self.lock,0)
            start.assert_not_called()

    def test_unattended_wait_has_a_limit_and_does_not_steal_lease(self):
        self.assertEqual(e.status(self.root)["state"],"inactive")
        self.assertFalse((self.root/"worker.lock").exists())
        now = [0]
        def advance(seconds):
            now[0] += seconds
        device = ("pty", ("board","slot"), "unit")
        with e.acquire(self.lock), patch.object(e,"identify",return_value=[device]), \
             patch.object(time,"monotonic",side_effect=lambda:now[0]), \
             patch.object(time,"sleep",side_effect=advance), patch.object(e,"run") as start:
            e.supervise(self.root,self.lock,0)
            self.assertEqual(now[0],1800)
            self.assertEqual(e.read(self.root/"done.json"),
                             dict(state="wait-timeout",attempt=0,reason="shared-lock"))
            self.assertIsNone(e.acquire(self.lock))
            start.assert_not_called()

    def test_silent_port_releases_and_stops_after_three_attempts(self):
        now = [0]
        def advance(seconds):
            now[0] += seconds
        def silent(args, writer, monitor, expected):
            writer.append([dict(kind="connected",host_ns=now[0]*10**9)])
            advance(30)
            writer.append([])
            self.fail("silent input not detected")
        with patch.object(e,"identify",return_value=[("pty", ("board","slot"), "unit")]), \
             patch.object(e,"available",return_value=True), patch("live_soak.listen",side_effect=silent), \
             patch.object(time,"perf_counter_ns",side_effect=lambda:now[0]*10**9), \
             patch.object(time,"monotonic",side_effect=lambda:now[0]), \
             patch.object(time,"sleep",side_effect=advance):
            e.supervise(self.root,self.lock,0)
        result = e.status(self.root)
        self.assertEqual(result["state"],"exhausted")
        self.assertEqual([r["state"] for r in result["attempts"]],["silent"]*3)
        with e.acquire(self.lock):
            self.assertEqual(now[0],110)

    def test_watchdog_requires_a_live_main_loop(self):
        address = "memorix-watchdog-"+str(os.getpid())
        with socket.socket(socket.AF_UNIX,socket.SOCK_DGRAM) as receiver, \
             patch.dict(os.environ,dict(NOTIFY_SOCKET="@"+address,WATCHDOG_USEC="60000000",
                                        WATCHDOG_PID=str(os.getpid()))), \
             patch.object(time,"monotonic",side_effect=[1,20,21]):
            receiver.bind("\0"+address)
            receiver.settimeout(.2)
            pulse = e.watchdog()
            pulse()
            self.assertEqual(receiver.recv(64),b"WATCHDOG=1")
            pulse()
            with self.assertRaises(socket.timeout):
                receiver.recv(64)
            pulse()
            self.assertEqual(receiver.recv(64),b"WATCHDOG=1")

    def test_reserve_free_space_before_opening_serial(self):
        with patch.object(e,"identify",return_value=[("pty", ("board","slot"), "unit")]), \
             patch.object(e,"available",return_value=True), patch("live_soak.listen") as stream, \
             patch("live_soak.health",return_value=dict(temperature_c=35,free_mib=200)):
            e.supervise(self.root,self.lock,0)
            stream.assert_not_called()
        result = e.status(self.root)
        self.assertEqual(result["state"],"review")
        self.assertIn("low-space",result["attempts"][0]["reasons"])

    def test_missing_device_stops_instead_of_polling_forever(self):
        with patch.object(e,"identify",return_value=[]), patch.object(e,"run") as start, \
             patch.object(time,"monotonic",side_effect=[0,0,0,0,1800]):
            e.supervise(self.root,self.lock,0)
            start.assert_not_called()
        self.assertEqual(e.read(self.root/"done.json")["reason"],"device")


if __name__=="__main__":
    unittest.main()
