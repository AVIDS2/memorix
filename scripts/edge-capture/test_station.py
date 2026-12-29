"""Offline tests. No SSH, sudo, USB or clock modification."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

from soak import packet
import board
from station_status import check, measure, snapshot
from station_time import PROBE, sync
from journal import Journal, read, summary
from pull import pull, retry_remote
from station_clock import anchor, window, saved_anchor, NS
from trigger import Monitor
import live_soak


class Endurance(unittest.TestCase):
    @patch("live_soak.health",return_value=dict(temperature_c=40,free_mib=800))
    def test_duration_and_missing_data_are_checked_independently(self,_):
        with tempfile.TemporaryDirectory() as tmp:
            monitor=Monitor()
            progress=live_soak.Progress(Path(tmp),6,monitor)
            progress.append(monitor.observe(b"",0,0,"connected"))
            self.assertEqual(progress.write("finished",6*NS)["state"],"review")
            for i in range(9):
                t=i*700_000_000
                progress.append(monitor.observe(packet(i,i*700),t,t))
            self.assertEqual(progress.write("finished",6*NS)["state"],"passed")
            self.assertIn("gap",progress.write("finished",10*NS)["reasons"])
            self.assertIn("short-run",progress.write("finished",6*NS-1)["reasons"])
            progress.append(monitor.observe(b"",6*NS,6*NS,"disconnect"))
            self.assertIn("disconnect",progress.write("finished",6*NS)["reasons"])

    def test_stop_and_failure_never_report_success(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)/"trial"
            def stop(args,progress,monitor):
                (root/"STOP").touch()
                progress.append([])
            args=Mock(seconds=10)
            with patch("live_soak.listen",side_effect=stop):
                self.assertEqual(live_soak.run(args,root)["state"],"stopped")
            with self.assertRaises(FileExistsError):
                live_soak.run(args,root)
            root=Path(tmp)/"error"
            with patch("live_soak.listen",side_effect=OSError),self.assertRaises(OSError):
                live_soak.run(args,root)
            self.assertEqual(json.loads((root/"status.json").read_bytes())["state"],"failed")


class Clock(unittest.TestCase):
    def test_archived_estimate_stays_with_its_original_boot(self):
        sample = dict(boot="first",mono=NS,pc=90*NS,rtt=4000000)
        with patch("station_clock.Path.read_text",return_value=json.dumps(sample)):
            self.assertEqual(saved_anchor("first",2*NS),sample)
            self.assertIsNone(saved_anchor("second",2*NS))
            self.assertIsNone(saved_anchor("first",4000*NS))
        report = dict(metadata=dict(recorder_boot="first",source="usb",pc_anchor=sample),
                      recorder_range_ns=[2*NS,3*NS])
        timing = window(report,dict(recorder_boot="second"))
        self.assertEqual(timing["state"],"recorded-pc-estimate")
        self.assertEqual(timing["start_ns"],91*NS)
        report["recorder_range_ns"][-1] = 4000*NS
        self.assertEqual(window(report,dict(recorder_boot="second"))["state"],"different-boot")

    def test_no_write_on_busy_check_or_correct_time(self):
        for offset, busy, apply, status in [(0,False,True,"within-tolerance"),
                (-49243029,True,True,"busy"),(-49243029,False,False,"check-only")]:
            call = Mock(return_value=dict(wall=10**18+offset*NS,mono=77,boot="x",busy=busy))
            with patch("station_time.time.time_ns",return_value=10**18):
                self.assertEqual(sync(call,apply)["status"],status)
            call.assert_called_once_with()

    @patch("station_time.time.time_ns",return_value=10**18)
    def test_verification_and_lock_race(self,_):
        before = dict(wall=0,mono=10,boot="x",busy=False)
        for code in (75,76):
            call = Mock(side_effect=[before,subprocess.CalledProcessError(code,"ssh")])
            self.assertEqual(sync(call,True)["status"],"busy" if code==75 else "stale")
        for wall, status in [(10**18,"verified"), (0,"verify-failed")]:
            call = Mock(side_effect=[before,dict(boot="x"),dict(before,wall=wall)])
            self.assertEqual(sync(call,True)["status"],status)
            self.assertEqual(call.call_args_list[1].args,("x",10**18-10,5*NS+10))

    @patch("station_time.time.time_ns",return_value=10**18)
    def test_refresh_anchor_before_setting_time(self,_):
        before = dict(wall=0,mono=10,boot="x",busy=False)
        sample = dict(boot="y",mono=77,pc=10**18+123)
        call = Mock(return_value=before)
        self.assertEqual(sync(call,True,lambda:sample)["status"],"stale")
        call.assert_called_once_with()
        sample["boot"]="x"
        call = Mock(side_effect=[before,dict(boot="x"),dict(before,wall=10**18)])
        self.assertEqual(sync(call,True,lambda:sample)["status"],"verified")
        self.assertEqual(call.call_args_list[1].args,("x",sample["pc"]-77,5*NS+77))

    def test_only_quiet_paired_sftp_is_exempt(self):
        # Run just the remote process check against synthetic Linux snapshots.
        from types import SimpleNamespace
        ns = dict(Path=Path, subprocess=subprocess, time=Mock(),
                  os=SimpleNamespace(getuid=lambda:1000, getpid=lambda:100))
        exec(PROBE[PROBE.index("def busy():"):PROBE.index("if not sys.argv[1:]:")],ns)
        idle = "1 0 sshd\n2 0 sshd\n3 2 sftp-server\n100 1 python"
        status = "State: S (sleeping)\nvoluntary_ctxt_switches: 5\nnonvoluntary_ctxt_switches: 2"
        for processes,second,busy in [
            (idle,status,False),
            (idle,status.replace("5","6"),True),
            (idle,status.replace("sleeping","running"),True),
            (idle+"\n4 0 sshd",status,True),
            (idle+"\n4 1 python",status,True),
            (idle.replace("2 0 sshd\n",""),status,True),
        ]:
            with patch.object(subprocess,"check_output",return_value=processes), \
                 patch.object(Path,"read_text",side_effect=[status,second]):
                self.assertEqual(ns["busy"](),busy)

    def test_host_step_blocks_writes(self):
        call = Mock(return_value={"wall":0})
        with patch("station_time.time.time_ns",side_effect=[10**18,10**18+NS]),self.assertRaises(RuntimeError):
            sync(call,True)
        call.assert_called_once()

    def test_time_mapping_does_not_follow_wall_step(self):
        h = dict(recorder_boot="a",mono_ns=5*NS,utc_ns=42)
        anchor(h,100*NS,102*NS,2*NS)
        report = dict(metadata=dict(source="usb",recorder_boot="a"),
                      recorder_range_ns=[NS,3*NS],wall_jumps=1)
        self.assertTrue(h["check_clock"])
        mapped = window(report,h)
        self.assertEqual((mapped["start_ns"],mapped["end_ns"]),(97*NS,99*NS))
        for key,value,state in [("recorder_boot","b","different-boot"),("stable_sample",False,"unstable-host"),
                                ("mono_ns",3700*NS,"stale-anchor"),("mono_ns",2*NS,"invalid-range")]:
            self.assertEqual(window(report,dict(h,**{key:value}))["state"],state)
        report["metadata"]["source"]="fixture"
        self.assertEqual(window(report,h)["state"],"unanchored")


class Recovery(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        for name in ["outbox","delivered"]:
            (self.root/name).mkdir()
        self.path = self.root/"outbox/session.db"
        self.meta = dict(device="station3",environment="lab",profile="test",calibration="a",
                         firmware="b",source="usb",recorder_boot="old")

    def test_abrupt_writer_exit_and_recovery(self):
        # Process exits after one durable transaction and a second uncommitted delete.
        source = """
import os,sys,json
sys.path.insert(0,sys.argv[1])
from journal import Journal
j=Journal(sys.argv[2],json.loads(sys.argv[3]),8)
j.append([dict(kind="connected",amount=1,packet=None,host_ns=1,utc_ns=1)])
j.db.execute("DELETE FROM events")
os._exit(9)
"""
        run = subprocess.run([sys.executable,"-B","-c",source,str(Path(board.__file__).parent),
                              str(self.path),json.dumps(self.meta)])
        self.assertEqual(run.returncode,9)
        with patch("board.boot_id",return_value="old"):
            self.assertFalse(board.offer(self.root,"station3","lab")["records"])
        with patch("board.boot_id",return_value="new"),patch("station_clock.boot_id",return_value="new"):
            data = board.offer(self.root,"station3","lab")
            item = data["records"][0]
            self.assertEqual(item["report"]["status"],"interrupted")
            self.assertEqual(item["report"]["total"],1)
            with self.assertRaises(OSError):
                pull(lambda *a:data,"station3","lab",self.root,save=Mock(side_effect=OSError))
            self.assertEqual(read(self.path)["status"],"open")
            for _ in range(2):
                board.acknowledge(self.root,item["name"],item["receipt"])
            with self.assertRaises((ValueError,OSError)):
                board.acknowledge(self.root,item["name"],"0"*64)
            self.assertEqual(read(self.root/"delivered"/self.path.name)["total"],1)

    def test_reserve_rollback_and_wall_jump(self):
        j = Journal(self.path,self.meta,16)
        monitor = Monitor()
        try:
            for i in range(3):
                j.append(monitor.observe(packet(i,i*700),i*700000000,i*700000000+(i==2)*49243029*NS))
            with patch("journal.shutil.disk_usage",return_value=Mock(free=0)),self.assertRaises(OSError):
                j.append([], "closed")
        finally:
            j.close()
        s = summary(read(self.path))
        self.assertEqual((s["status"],s["wall_jumps"],s["retained_ready"]),("open",1,2))

    @patch("pull.time.sleep")
    def test_ssh_retries_are_bounded(self,delay):
        fails = subprocess.CalledProcessError(255,"ssh")
        with patch("pull.remote",side_effect=[fails,subprocess.TimeoutExpired("ssh",1),{"ok":1}]):
            self.assertEqual(retry_remote("host","offer"),{"ok":1})
        self.assertEqual(delay.call_count,2)
        with patch("pull.remote",side_effect=fails) as run,self.assertRaises(subprocess.CalledProcessError):
            retry_remote("host","ack")
        self.assertEqual(run.call_count,3)


class Status(unittest.TestCase):
    def test_ssh_prompt_is_opt_in_and_preserves_host_checks(self):
        for login in (False, True):
            with patch("pull.subprocess.run", return_value=Mock(stdout=b'{"utc_ns":1,"free_mib":900}')) as run:
                self.assertEqual(check("station3", "board", "lab", None, login=login)["link"], "online")
                options = run.call_args.args[0]
                self.assertEqual("BatchMode=yes" in options, not login)
                for flag in ("StrictHostKeyChecking=yes", "NumberOfPasswordPrompts=1", "ClearAllForwardings=yes"):
                    self.assertIn(flag, options)

    def test_unavailable_is_not_a_stale_temperature(self):
        for error, reason in [(subprocess.TimeoutExpired("ssh", 1), "timeout"),
                              (subprocess.CalledProcessError(75, "ssh"), "busy"),
                              (subprocess.CalledProcessError(255, "ssh"), "ssh-unavailable")]:
            with patch("station_status.remote", side_effect=error) as call:
                result = check("station3", "board", "lab", None)
                call.assert_called_once_with("station3", "status", batch=True)
                self.assertEqual(result["link"], reason)
                self.assertNotIn("readings", result)

    @unittest.skipUnless((Path(board.__file__).parent / "station_status.mjs").is_file(),
                         "SDK persistence runs on the host")
    def test_device_memory_across_gap_and_boot(self):
        with tempfile.TemporaryDirectory() as tmp:
            def sample(data, host="station3", environment="lab"):
                with patch("station_status.measure", return_value=data):
                    result = check(host, "board", environment, Path(tmp))
                self.assertNotIn("secret-boot", json.dumps(result))
                return result["memory"]
            reading = dict(recorder_boot="secret-boot", free_mib=800, temperature_c=45)
            online = dict(link="online", sample=reading)
            first = sample(online)
            reading["temperature_c"] = 47
            self.assertFalse(sample(online)["changed"])
            self.assertTrue(sample(dict(link="busy"))["changed"])
            reading.update(recorder_boot="other", free_mib=200)
            after = sample(online)
            self.assertTrue(after["reboot"])
            self.assertEqual(after["previousLink"], "busy")
            self.assertFalse(sample(online)["changed"])
            self.assertIsNone(sample(online, host=None)["previousLink"])
            self.assertIsNone(sample(online, environment="other")["previousLink"])

    def test_diagnostics_and_clock(self):
        with patch("station_status.remote", return_value=dict(utc_ns=1, free_mib=10)):
            state = snapshot(measure("board"))
        self.assertEqual((state["clock"], state["storage"]), ("check", "low"))
        with self.assertRaises(ValueError):
            snapshot(dict(link="online", sample=dict(free_mib=1, temperature_c=float("nan"))))


if __name__ == "__main__":
    unittest.main()
