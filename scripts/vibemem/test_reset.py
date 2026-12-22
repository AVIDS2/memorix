"""No model or external checkout. Exercise the supervisor on disposable files."""
from hashlib import sha256
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from reset import RESOURCES, inspect_root, measure
from vmb_inputs import LOCK, TASKS, canonical
from workspace import workspace_manifest, write_seed


class ResetTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        task = TASKS["pulumi__actions-994"]
        self.root = Path(tmp.name) / "solver"
        self.folder = Path(tmp.name) / task["id"]
        self.private = self.folder / "off"
        self.private.mkdir(parents=True)
        self.resources = {name: name + "-01" for name in RESOURCES}
        for name in RESOURCES:
            (self.root / name).mkdir(parents=True)
        self.packet = canonical(dict(instance_id=task["id"], repo=task["repo"], language=task["language"],
                                base_commit=task["base"], problem_statement="Synthetic statement"))
        self.files = [("src/test", 0o755, b"fixture"), ("binary", 0o644, b"\xff\x00")]
        self.summary = workspace_manifest(task["base"], self.files)
        for name, mode, data in [("input.json", 0o600, self.packet),
                                 ("workspace/src/test", 0o755, b"fixture"),
                                 ("workspace/binary", 0o644, b"\xff\x00")]:
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
            if os.name == "posix":
                path.chmod(mode)
        (self.folder / "off.json").write_bytes(self.packet)
        self.delivery = dict(arm="off", history=[], memoryTokens=0, inputDigest=sha256(self.packet).hexdigest(),
                             seedDigest=write_seed(self.private / "input.tar", self.files, self.packet))

    def check(self):
        with patch.dict(LOCK["targets"], {self.folder.name: self.delivery["inputDigest"]}):
            return measure(self.folder, self.summary, self.delivery, self.files, self.root,
                           "experiment", self.resources)

    def test_only_clean_posix_root_yields_a_single_external_measurement(self):
        record = self.private / "reset.json"
        if os.name != "posix":
            with self.assertRaisesRegex(ValueError, "POSIX"):
                self.check()
            self.assertFalse(record.exists())
            return
        result = self.check()
        self.assertFalse(result["solverExecuted"])
        self.assertEqual(result["resetDigest"], sha256(record.read_bytes()).hexdigest())
        reset = json.loads(record.read_bytes())
        self.assertEqual(reset["isolated"], self.resources)
        self.assertEqual(reset["workspaceDigest"], self.summary["digest"])
        self.assertEqual(reset["empty"], ["home", "cache", "database"])
        self.assertNotIn(str(self.root), record.read_text())
        with self.assertRaises(FileExistsError):
            self.check()

    def test_stale_data_extra_directory_or_modified_file_is_rejected(self):
        self.assertEqual(inspect_root(self.root, self.files, self.packet), os.name == "posix")
        for name in ("home", "cache", "database", "workspace/src", ""):
            with self.subTest(name=name), TemporaryDirectory(dir=self.root / name):
                with self.assertRaisesRegex(ValueError, "Unexpected entry"):
                    self.check()
        for name in ("input.json", "workspace/binary"):
            path = self.root / name
            original = path.read_bytes()
            path.write_bytes(b"x" * len(original))
            with self.assertRaisesRegex(ValueError, "bytes differ"):
                self.check()
            path.write_bytes(original)
        (self.root / "workspace/binary").unlink()
        with self.assertRaises(FileNotFoundError):
            self.check()
        self.assertFalse((self.private / "reset.json").exists())

    def test_shared_file_is_rejected_even_if_contents_match(self):
        os.link(self.root / "input.json", self.private / "shared")
        with self.assertRaisesRegex(ValueError, "ordinary files"):
            self.check()

    @unittest.skipUnless(os.name == "posix", "requires POSIX modes and symlinks")
    def test_mode_drift_and_link_to_empty_directory(self):
        path = self.root / "workspace/src/test"
        path.chmod(0o644)
        with self.assertRaisesRegex(ValueError, "permissions"):
            self.check()
        path.chmod(0o755)
        cache = self.root / "cache"
        cache.rmdir()
        cache.symlink_to(self.root / "home", target_is_directory=True)
        with self.assertRaisesRegex(ValueError, "ordinary directories"):
            self.check()
        self.assertFalse((self.private / "reset.json").exists())

    def test_off_input_cannot_carry_memory_even_with_consistent_archive_digests(self):
        target = json.loads(self.packet)
        changed = canonical({**target, "memory": "Unexpected history\n\n"})
        (self.folder / "off.json").write_bytes(changed)
        (self.root / "input.json").write_bytes(changed)
        (self.private / "input.tar").unlink()
        self.delivery.update(inputDigest=sha256(changed).hexdigest(),
                             seedDigest=write_seed(self.private / "input.tar", self.files, changed))
        with patch.dict(LOCK["targets"], {self.folder.name: sha256(self.packet).hexdigest()}):
            with self.assertRaisesRegex(ValueError, "memory"):
                measure(self.folder, self.summary, self.delivery, self.files, self.root,
                        "experiment", self.resources)
        self.assertFalse((self.private / "reset.json").exists())

    def test_reused_resource_or_changed_seed_prevents_measurement(self):
        with patch.dict(self.resources, cache=self.resources["home"]):
            with self.assertRaisesRegex(ValueError, "distinct"):
                self.check()
        (self.private / "input.tar").write_bytes(b"changed")
        self.delivery["seedDigest"] = sha256(b"changed").hexdigest()
        with self.assertRaisesRegex(ValueError, "Seed"):
            self.check()
        self.assertFalse((self.private / "reset.json").exists())


if __name__ == "__main__":
    unittest.main()
