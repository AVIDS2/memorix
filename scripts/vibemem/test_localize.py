"""No network, solver, hidden answers or evaluator table needed."""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from compare import verify_dependencies
from localize import ARMS, collect, dispatch, index, paired, rank, recent, source


class LocalizationTests(unittest.TestCase):
    def test_separate_dependency_lock_required(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "source").mkdir()
            (root / "source/package-lock.json").write_text("baseline")
            (root / "package-lock.json").write_text("candidate")
            tool = root / "node_modules/tsup/dist/cli-default.js"
            tool.parent.mkdir(parents=True)
            tool.touch()
            with self.assertRaisesRegex(ValueError, "Different dependency lock"):
                verify_dependencies(root / "source", root)
            (root / "package-lock.json").write_text("baseline")
            self.assertEqual(len(verify_dependencies(root / "source", root)), 64)

    def test_no_test_answers_and_duplicate_paths_count_once(self):
        self.assertTrue(source("src/renderer.tsx"))
        for path in ["test/a.js", "a.test.ts", "dist/main.js", "a.d.ts", "vendor/index.js"]:
            self.assertFalse(source(path))
        scores = index([("a.ts", 0, b"formatter"), ("b.js", 0, b"other"),
                        ("a.spec.js", 0, b"formatter")], "formatter")
        self.assertEqual(rank(scores, ""), ["a.ts", "b.js"])
        self.assertEqual(rank({"a": 1, "b": .6}, "Files in submitted diff: b, b"), ["a", "b"])

    def test_recent_control_is_numeric_and_bounded(self):
        review = {"summaries": [{"source": "repo-" + str(n), "tokens": 250} for n in (9, 12, 31)]}
        self.assertEqual(recent(review), ["repo-31", "repo-12"])

    def test_paired_counts_treat_missing_ranks_as_misses(self):
        from vmb_inputs import TASKS
        rows = [{"id": key, "rank": {"candidate": a, "off": b}}
                for key, (a, b) in zip(TASKS, [(2, None), (5, 1), (1, 2)])]
        self.assertEqual(paired(rows, "off", 3)["delta"], 0)
        self.assertEqual(paired(rows, "off", 5)["wins"], 1)

    def test_blind_rotation_and_missing_answer(self):
        trials = [{"id": str(n), "issue": "fix", "files": ["a.js", "b.js", "c.js", "d.js"],
                   "arms": {a: {"memory": chr(97+i) + ".js", "rank": ["private"]} for i, a in enumerate(ARMS)}}
                  for n in range(5)]
        with TemporaryDirectory() as tmp:
            dest = Path(tmp) / "blind"
            dispatch(trials, dest)
            for i in range(4):
                data = (dest / f"{i}.txt").read_text()
                self.assertNotIn("private", data)
                chosen = []
                for line in data.splitlines():
                    first = ord(line.split('"')[3][0]) - 97
                    chosen.append([(first + j) % 4 for j in range(4)])
                (dest / f"{i}.json").write_text(json.dumps(chosen))
            answers = collect(trials, dest)
            for mapping in answers.values():
                self.assertEqual(list(mapping[a][0] for a in ARMS), trials[0]["files"])
            for invalid in ([], [[0, 1, 2, 3]] * 5, [[1, 1, 2, 3]] * 5,
                            [[4, 0, 1, 2]] * 5, [[False, 2, 3, 1]] * 5):
                (dest / "0.json").write_text(json.dumps(invalid))
                with self.assertRaises(ValueError):
                    collect(trials, dest)
