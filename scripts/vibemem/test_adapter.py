"""Run with VibeMemBench/scripts on PYTHONPATH after building Memorix."""
from dataclasses import replace
from pathlib import Path
import unittest
import tempfile
import json

from memory_interface import HistorySession, MemoryScope
from memorix import MEMORY_SYSTEM, TASKS
from replay import replay

TASK = TASKS["pulumi__actions-994"]
SCOPE = MemoryScope("pilot:A", TASK["repo"], "pulumi__actions", TASK["language"],
                    TASK["id"], TASK["base"], "")


def history(number=117):
    return HistorySession(f"pulumi__actions-{number}", [
        {"role": "user", "content": "<pr_description>Resolve orchardcache expiry</pr_description>INSTRUCTION_SENTINEL"},
        {"role": "tool", "extra": {"returncode": 1, "raw_output": "TOOL_SENTINEL"}},
        {"role": "exit", "extra": {"submission": "diff --git a/src/orchardcache.ts b/src/orchardcache.ts\n+PATCH_SENTINEL"}},
    ], None, {"issue_number": number, "target_issue_number": 994})


class AdapterTests(unittest.TestCase):
    def test_real_sdk_roundtrip_and_isolation(self):
        m = MEMORY_SYSTEM()
        self.addCleanup(m.close)
        self.assertEqual(m.search("orchardcache", scope=SCOPE, top_k=5), [])
        for _ in range(2):
            m.add(history(), scope=SCOPE)
        self.assertEqual(m.count(), 1)
        rows = m.search("orchardcache", scope=SCOPE, top_k=1)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0].source_session_id, "pulumi__actions-117")
        self.assertIn("src/orchardcache.ts", rows[0].content)
        self.assertIn("Nonzero tool exits: 1", rows[0].content)
        self.assertNotIn("SENTINEL", rows[0].content)
        self.assertLessEqual(rows[0].metadata["tokens"], 600)
        for bad in (replace(SCOPE, user_id="pilot:B"), replace(SCOPE, repo="other/actions"),
                    replace(SCOPE, base_commit="other"), replace(SCOPE, language="js")):
            with self.assertRaises(ValueError):
                m.search("orchardcache", scope=bad, top_k=5)
        with self.assertRaises(ValueError):
            m.add(replace(history(), session_id="elsewhere__actions-117"), scope=SCOPE)
        for n in (116, 994, 999):
            with self.assertRaises(ValueError):
                m.add(history(n), scope=SCOPE)
        self.assertEqual(m.count(), 1)

    def test_replay_rejects_changed_statement_before_opening_histories(self):
        with tempfile.TemporaryDirectory() as root:
            target = Path(root) / "target.json"
            target.write_text(json.dumps({"instance_id": TASK["id"], "repo": TASK["repo"],
                "language": TASK["language"], "base_commit": TASK["base"],
                "problem_statement": "a substituted target answer"}), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "target digest"):
                replay(target, Path(root))

    def test_valid_metadata_cannot_launder_a_substituted_trajectory(self):
        from vmb_inputs import history_paths, load_history
        with tempfile.TemporaryDirectory() as root:
            _, _, relative = next(history_paths(TASK))
            path = Path(root) / relative
            path.parent.mkdir(parents=True)
            path.write_text(json.dumps({"messages": history().messages}), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "history digest"):
                load_history(Path(root), relative)

    def test_bad_session_at_end_of_batch_writes_nothing(self):
        m = MEMORY_SYSTEM()
        self.addCleanup(m.close)
        with self.assertRaises(ValueError):
            m.add_many([history(), history(994)], scope=SCOPE)
        self.assertEqual(m.count(), 0)
        self.assertEqual(list(m._data.iterdir()), [])

    def test_incomplete_cohort_keeps_every_id_without_reporting_solver_results(self):
        from replay import cohort
        from vmb_inputs import audit
        with tempfile.TemporaryDirectory() as root:
            result = cohort(Path(root), Path(root))
            self.assertEqual(result["failed"], 21)
            self.assertEqual([row["target"] for row in result["results"]], list(TASKS))
            self.assertFalse(any(row["solverExecuted"] for row in result["results"]))
            self.assertEqual(len(audit(Path(root), Path(root))["differences"]), 503)

    def test_forbids_evaluator_fields(self):
        with tempfile.TemporaryDirectory() as root:
            target = Path(root) / "target.json"
            target.write_text(json.dumps({"instance_id": TASK["id"], "repo": TASK["repo"],
                "language": TASK["language"], "base_commit": TASK["base"],
                "problem_statement": "test", "patch": "secret answer"}), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "five solver fields"):
                replay(target, Path(root))


if __name__ == "__main__":
    unittest.main()
