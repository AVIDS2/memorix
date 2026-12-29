"""Small, synthetic, offline tests. Build the regular JS SDK before running."""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

CLIENT = Path(__file__).resolve().parents[2] / "clients" / "robot_replay"
sys.path.insert(0, str(CLIENT))
from diagnosis import diagnose, STAGES
from recordings import TASK, CAMERA, read_episode, manifest

NOTE = "Review the last unoccluded frame </script><script>alert(42)</script>"


def fixture(root, time, score=60):
    name = f"20261222T{time}Z-ep0001"
    target = root / "episodes" / name
    target.mkdir(parents=True, exist_ok=True)
    info = dict(episode_id=name, task=TASK, steps=5, frames=2,
                started_utc=f"2026-12-22T{time[:2]}:{time[2:4]}:{time[4:]}Z")
    stages = [dict(id=k, status="achieved" if score == 100 or i < 2 else "in_progress")
              for i, k in enumerate(STAGES)]
    rows = [dict(t=i, ms=i*1000, lcmd=1, lmeas=0.8, rcmd=2, rmeas=1.8, ph=0,
                 model=TASK + "/phase0", sign="PRE_CONTACT", itv=False,
                 frames={CAMERA: f"t{i}.png"} if i in (1, 3) else {},
                 subgoals=dict(achieved_points=score if i >= 3 else 0, total_points=100, stages=stages))
            for i in range(5)]
    (target / "flight.jsonl").write_text("\n".join(map(json.dumps, [info] + rows)))
    return info, rows


class ReplayTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.a, self.rows = fixture(self.root, "010000")
        self.b, _ = fixture(self.root, "010030")
        self.c, _ = fixture(self.root, "010100", 100)
        self.manifest = self.root / "episodes_manifest.json"
        self.save([self.c, self.b, self.a])

    def save(self, entries):
        self.manifest.write_text(json.dumps(dict(task=TASK, episodes=entries)))

    def replay(self, *args, fail=False, device="arm", environment="lab", profile="v1"):
        process = subprocess.run([sys.executable, "-B", str(CLIENT / "replay.py"), str(self.root),
                                  "--memory", str(self.root / "state"), "--device", device,
                                  "--environment", environment, "--profile", profile, *args],
                                 capture_output=True, encoding="utf8", timeout=45)
        if fail:
            self.assertNotEqual(process.returncode, 0)
            return
        self.assertEqual(process.returncode, 0, process.stderr)
        return json.loads(process.stdout)

    def test_distinguish_conflict_from_success_and_no_future_frame(self):
        rows = read_episode(self.root, self.c, "jsonl")[0]
        case, timeline = diagnose(self.c, rows)
        self.assertEqual(case["finding"], "score-without-contact")
        self.assertEqual(case["firstFinalScore"], 3)
        self.assertEqual([r["camera"] for r in timeline], [None, 1, 1, 3, 3])
        rows[2]["sign"] = "CONTACT_VERIFIED"
        self.assertEqual(diagnose(self.c, rows)[0]["finding"], "insufficient-evidence")
        rows[3]["sign"] = "PLACE_AND_RELEASE"
        self.assertEqual(diagnose(self.c, rows)[0]["finding"], "reported-complete")
        rows[3]["itv"] = True
        self.assertEqual(diagnose(self.c, rows)[0]["finding"], "insufficient-evidence")

    def test_reject_incomplete_and_out_of_order_before_writes(self):
        self.rows[2]["ms"] = 500
        with self.assertRaisesRegex(ValueError, "unordered"):
            diagnose(self.a, self.rows)
        self.a["steps"] += 1
        self.save([self.b, self.a])
        self.replay(fail=True)
        self.assertFalse((self.root / "state").exists())

    def test_duplicate_or_unsafe_paths(self):
        self.save([self.a, self.a])
        with self.assertRaises(ValueError):
            manifest(self.root)
        self.save([dict(self.a, episode_id="../other")])
        with self.assertRaises(ValueError):
            manifest(self.root)

    def test_regression_check_precedes_memory(self):
        spec = self.root / "expect.json"
        spec.write_text(json.dumps({self.c["episode_id"]: dict(firstFinalScore=0)}))
        self.replay("--expect", str(spec), fail=True)
        self.assertFalse((self.root / "state").exists())

    def test_review_restart_scope_withdraw_and_source_change(self):
        episode = self.a["episode_id"]
        page = self.root / "viewer.html"
        first = self.replay("--review", episode, "--note", NOTE, "--html", str(page))
        self.assertNotIn(NOTE, page.read_text(encoding="utf8"))
        self.assertEqual(first["memory"]["inserted"], 3)
        again = self.replay()
        self.assertEqual(again["memory"]["inserted"], 0)
        a, b, c = [e["memory"] for e in again["episodes"]]
        self.assertEqual(b["review"]["note"], NOTE)
        self.assertEqual(b["previous"]["observationId"], a["observationId"])
        for other in (a, c):
            self.assertNotIn("review", other)
        for kw in ({"device": "arm2"}, {"environment": "lab2"}, {"profile": "v2"}):
            self.assertEqual(self.replay(**kw)["stats"]["reviewedHints"], 0)
        self.assertEqual(self.replay("--retire", episode)["stats"]["reviewedHints"], 0)
        self.assertEqual(self.replay()["stats"]["reviewedHints"], 0)
        self.replay("--review", episode, "--note", "revised")
        self.assertEqual(self.replay()["episodes"][1]["memory"]["review"]["note"], "revised")
        self.save([self.b, self.c])
        self.assertEqual(self.replay()["stats"]["reviewedHints"], 0)
        self.save([self.a, self.b, self.c])
        path = self.root / "episodes" / episode / "flight.jsonl"
        path.write_text(path.read_text().replace("0.8", "0.7"))
        self.assertEqual(self.replay()["stats"]["reviewedHints"], 0)

    def test_separate_batch_rechecks_archived_evidence(self):
        archive = self.root / "earlier"
        a, rows = fixture(archive, "005900")
        (archive / "episodes_manifest.json").write_text(json.dumps(dict(task=TASK, episodes=[a])))
        self.save([a])
        fixture(self.root, "005900")
        self.replay("--review", a["episode_id"], "--note", NOTE)
        self.save([self.b, self.c])
        args = ("--history", str(archive))
        result = self.replay(*args)
        self.assertEqual(result["memory"]["inserted"], 2)
        self.assertEqual(result["stats"]["episodes"], 2)
        self.assertEqual(result["stats"]["reviewedHints"], 1)
        self.assertEqual(result["episodes"][0]["memory"]["review"]["episode"], a["episode_id"])
        self.assertEqual(self.replay()["stats"]["reviewedHints"], 0)
        other = self.replay(*args, device="other")
        self.assertEqual(other["memory"]["inserted"], 2)
        self.assertEqual(other["stats"]["priorCases"], 0)
        rows[0]["lmeas"] += 0.01
        (archive / "episodes" / a["episode_id"] / "flight.jsonl").write_text(
            "\n".join(map(json.dumps, [a] + rows)))
        changed = self.replay(*args)
        self.assertEqual(changed["memory"]["inserted"], 0)
        self.assertEqual(changed["stats"]["reviewedHints"], 0)

    def test_history_cannot_include_current_or_future_cases(self):
        self.replay("--history", str(self.root), fail=True)
        self.assertFalse((self.root / "state").exists())

    def test_overlapping_runs_and_future_reviews(self):
        overlap, _ = fixture(self.root, "010004")
        self.save([self.b, overlap, self.a])
        result = self.replay("--review", self.b["episode_id"], "--note", "later")
        self.assertEqual(result["stats"]["reviewedHints"], 0)
        self.assertNotIn("previous", result["episodes"][1]["memory"])


if __name__ == "__main__":
    unittest.main()
