"""Real Git objects, synthetic source. No benchmark code or model is executed."""
from hashlib import sha256
import os
from pathlib import Path
import subprocess
import tarfile
from tempfile import TemporaryDirectory
import unittest

from workspace import _path, snapshot, write_seed


class WorkspaceTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.objects = self.root / ".git/objects"
        self.git("init", "--quiet", "--template=")
        self.put("src/run.sh", b"#!/bin/sh\nexit 1\n", "100755")
        self.put("binary.dat", b"\x00\xff\r\n")
        self.put(".gitattributes", b"binary.dat export-ignore\n")
        self.base = self.commit()

    def git(self, *args, data=b""):
        env = {k: os.environ[k] for k in ("PATH", "SYSTEMROOT", "WINDIR", "PATHEXT") if k in os.environ}
        env.update(HOME=str(self.root), USERPROFILE=str(self.root), GIT_CONFIG_NOSYSTEM="1")
        return subprocess.check_output(["git", "-c", "user.name=fixture", "-c", "user.email=test@example.org",
                                        *args], cwd=self.root, env=env, input=data).decode().strip()

    def put(self, name, data, mode="100644"):
        oid = self.git("hash-object", "-w", "--stdin", data=data)
        self.git("update-index", "--add", "--cacheinfo", mode, oid, name)

    def commit(self):
        return self.git("commit-tree", self.git("write-tree"), "-m", "private evaluator commit message")

    def test_exact_base_only_and_no_solver_visible_metadata(self):
        self.put("later-answer.txt", b"FUTURE")
        self.git("update-ref", "HEAD", self.commit())
        (self.root / "private.txt").write_bytes(b"PRIVATE")
        files = snapshot(self.objects, self.base)
        body = b'{"problem_statement":"demo"}'
        path = self.root / "input.tar"
        meta = write_seed(path, files, body)
        self.assertEqual(meta, sha256(path.read_bytes()).hexdigest())
        with tarfile.open(path) as archive:
            self.assertEqual(set(archive.getnames()), {"input.json", "home", "cache", "database", "workspace",
                "workspace/src/run.sh", "workspace/.gitattributes", "workspace/binary.dat"})
            self.assertEqual(archive.extractfile("input.json").read(), body)
            self.assertEqual(archive.extractfile("workspace/binary.dat").read(), b"\x00\xff\r\n")
            self.assertEqual(archive.getmember("workspace/src/run.sh").mode, 0o755)
            for member in archive:
                self.assertTrue(member.isfile() or member.isdir())
                self.assertEqual((member.mtime, member.uid, member.gid), (0, 0, 0))
        self.assertEqual(write_seed(self.root / "other.tar", files, body), meta)
        with self.assertRaises(FileExistsError):
            write_seed(path, files, b"changed")

    def test_no_checkout_of_links_gitlinks_or_ambiguous_paths(self):
        self.put("escape", b"../outside", "120000")
        with self.assertRaises(ValueError):
            snapshot(self.objects, self.commit())
        self.git("update-index", "--force-remove", "escape")
        self.git("update-index", "--add", "--cacheinfo", "160000", self.base, "submodule")
        with self.assertRaises(ValueError):
            snapshot(self.objects, self.commit())
        omitted = []
        files = snapshot(self.objects, self.commit(), omitted_gitlinks=omitted)
        self.assertEqual(omitted, ["submodule"])
        self.assertNotIn("submodule", [name for name, _, _ in files])
        self.git("update-index", "--force-remove", "submodule")
        self.put("SRC/extra.ts", b"ambiguous")
        with self.assertRaises(ValueError):
            snapshot(self.objects, self.commit())

    def test_paths_cannot_escape_or_install_git_metadata(self):
        for name in ("/tmp/file", "..", "a//b", "a/../b", ".GIT/hooks/update", "safe/.git/config",
                     "C:/file", "a\\b", "aux.log", "src/file:stream", "dir./file", "src/file "):
            with self.subTest(name=name), self.assertRaises(ValueError):
                _path(name, {})

    def test_missing_commit_and_symbolic_revisions_are_not_accepted(self):
        for value in ("HEAD", "0" * 40, self.base + "^{tree}", self.git("write-tree")):
            with self.assertRaises(ValueError):
                snapshot(self.objects, value)


if __name__ == "__main__":
    unittest.main()
