"""Offline fixtures only. Run with the pinned memory_interface module on PYTHONPATH."""
from copy import deepcopy
from hashlib import sha256
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from packets import automatic, digest, packet, prepare, stage, verify
from vmb_inputs import LOCK, TASKS, canonical, history_paths


class PacketTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        task = TASKS["pulumi__actions-994"]
        self.key = task["id"]
        self.paths = list(history_paths(task))
        self.sources = [s for _, s, _ in self.paths]
        self.target = dict(instance_id=self.key, repo=task["repo"], language=task["language"],
                           base_commit=task["base"], problem_statement="Synthetic statement")
        self.plan = {"id": self.key, "history": ["history/" + p.as_posix() for _, _, p in self.paths],
                     "order": ["candidate", "off", "v2.2.0", "reviewed"]}
        self.review = {"revision": LOCK["revision"], "target": self.target,
                       "summaries": [dict(source=s, content="summary " + s, tokens=160) for s in self.sources]}
        self.selection = dict(reviewDigest=digest(self.review), sources=self.sources[1:2])
        self.pair = {}
        for i, arm in enumerate(["baseline", "candidate"]):
            sources = self.sources[i:i+1]
            _, tokens, content = packet(self.review, sources)
            row = dict(target=self.key, sources=sources, contentTokens=tokens, contentDigest=content)
            self.pair[arm] = dict(results=[row], commit=str(i) * 40)

    def test_blind_review_filters_history_and_has_no_ranks_or_answers(self):
        (self.root / (self.key + ".json")).write_bytes(canonical(self.target))
        hashes = {}
        for _, source, path in self.paths:
            body = {"messages": [
                {"role": "user", "content": "<pr_description>token=SENTINELVALUE " + source + "</pr_description>"},
                {"role": "tool", "content": "TOOL_SENTINEL"},
                {"role": "exit", "extra": {"submission": "diff --git a/src/a b/src/a\n+PATCH_SENTINEL"}},
            ]}
            (self.root / path).parent.mkdir(parents=True)
            (self.root / path).write_bytes(canonical(body))
            hashes[path.as_posix()] = digest(body)
        with patch.dict(LOCK["targets"], {self.key: digest(self.target)}), patch.dict(LOCK["history"], hashes):
            plan, review = prepare(self.root, self.root, self.key)
        self.assertEqual(plan["history"], self.plan["history"])
        self.assertEqual(set(review), {"revision", "target", "summaries"})
        self.assertEqual([s["source"] for s in review["summaries"]], self.sources)
        self.assertNotIn(b"SENTINEL", canonical(review))
        self.assertIn(b"[REDACTED]", canonical(review))
        for item in review["summaries"]:
            self.assertEqual(set(item), {"source", "content", "tokens"})

    def test_untrusted_selections_and_changed_replay_fail_before_writing(self):
        for change in ({"reviewDigest": "0" * 64}, {"notes": "ANSWER"}, {"sources": [self.key]},
                       {"sources": self.sources}, {"sources": self.sources[:1] * 2}, {"sources": None}):
            with self.assertRaises(ValueError):
                stage(self.root, self.plan, self.review, self.pair, {**self.selection, **change})
        for change in ({"contentDigest": "1" * 64}, {"contentTokens": 161}):
            pair = deepcopy(self.pair)
            pair["candidate"]["results"][0].update(change)
            with self.assertRaises(ValueError):
                automatic(self.plan, self.review, pair)
        self.assertEqual(list(self.root.iterdir()), [])

    def test_rebuild_detects_changed_archive_and_matching_rewritten_receipt(self):
        self.plan["base"] = self.target["base_commit"]
        args = (self.root, self.plan, self.review, self.pair, self.selection, self.root)
        with patch("packets.snapshot", return_value=[("main.ts", 0o644, b"const a = 1")]):
            receipt = stage(*args)
            self.assertEqual(verify(*args), receipt)
            folder = self.root / self.key
            path = folder / "candidate" / "input.tar"
            path.write_bytes(b"unexpected workspace")
            with self.assertRaisesRegex(ValueError, "Workspace differs"):
                verify(*args)
            receipt["deliveries"][0]["seedDigest"] = sha256(path.read_bytes()).hexdigest()
            (folder / "receipt.json").write_bytes(canonical(receipt))
            with self.assertRaisesRegex(ValueError, "receipt differs"):
                verify(*args)

    def test_only_the_requested_sources_cross_the_boundary(self):
        receipt = stage(self.root, self.plan, self.review, self.pair, self.selection)
        self.assertFalse(receipt["solverExecuted"])
        self.assertEqual([d["arm"] for d in receipt["deliveries"]], self.plan["order"])
        folder = self.root / self.key
        self.assertEqual(json.loads((folder / "receipt.json").read_bytes()), receipt)
        for delivery in receipt["deliveries"]:
            arm = delivery["arm"]
            data = json.loads((folder / (arm + ".json")).read_bytes())
            self.assertEqual(digest(data), delivery["inputDigest"])
            if arm == "off":
                self.assertEqual(delivery["history"], [])
                self.assertEqual(data, self.target)
            else:
                expected = 0 if arm == "v2.2.0" else 1
                self.assertEqual(data.pop("memory"), "summary " + self.sources[expected] + "\n\n")
                self.assertEqual(data, self.target)
                self.assertEqual(delivery["history"], self.plan["history"][1:2] if arm == "reviewed"
                                 else self.plan["history"])
        with self.assertRaises(FileExistsError):
            stage(self.root, self.plan, self.review, self.pair, self.selection)
        self.assertEqual(packet(self.review, [])[:2], (canonical(self.target), 0))


if __name__ == "__main__":
    unittest.main()
