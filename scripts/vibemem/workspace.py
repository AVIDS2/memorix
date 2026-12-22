"""Build data-only solver inputs offline from an evaluator-owned Git object cache."""
from __future__ import annotations

from hashlib import file_digest, sha1, sha256
from io import BytesIO
import os
from pathlib import Path
import re
import subprocess
import tarfile
from tempfile import TemporaryDirectory
from unicodedata import normalize

from vmb_inputs import canonical


def _path(name, seen):
    # Keep every component portable, including directories implicit in the tree.
    prefix = ""
    for part in name.split("/"):
        if (not part or part.endswith((" ", ".")) or part.casefold() == ".git"
                or re.search(r'[\x00-\x1f\\:*?"<>|]', part)
                or re.match(r"(?i)^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)", part)):
            raise ValueError("Unsafe workspace path")
        prefix += "/" + part
        key = normalize("NFC", prefix).casefold()
        if seen.setdefault(key, prefix) != prefix:
            raise ValueError("Ambiguous workspace path")


def snapshot(objects: Path, base: str, *, omitted_gitlinks=None):
    """Read only normal blobs from the pinned commit. No checkout, hooks or export filters."""
    if not re.fullmatch("[a-f0-9]{40}", base) or not objects.is_dir():
        raise ValueError("Expected a pinned commit and a local Git objects directory")
    with TemporaryDirectory(prefix="vmb-git-") as tmp:
        env = {k: os.environ[k] for k in ("PATH", "SYSTEMROOT", "WINDIR", "PATHEXT") if k in os.environ}
        env.update(HOME=tmp, USERPROFILE=tmp, TMP=tmp, TEMP=tmp, TMPDIR=tmp,
                   GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull,
                   GIT_ALLOW_PROTOCOL="", GIT_TERMINAL_PROMPT="0")

        def git(*args, data=b""):
            result = subprocess.run(["git", "--no-replace-objects", *args], cwd=tmp,
                                    env=env, timeout=90, input=data, capture_output=True)
            if result.returncode:
                raise ValueError("Cannot read the pinned tree from local Git objects")
            return result.stdout

        git("init", "--bare", "--quiet", "--template=")
        env["GIT_OBJECT_DIRECTORY"] = str(objects.resolve(strict=True))
        if git("cat-file", "-t", base) != b"commit\n":
            raise ValueError("Expected a commit object")
        records = git("ls-tree", "-rlz", base).split(b"\0")[:-1]
        if not 0 < len(records) <= 50_000:
            raise ValueError("Workspace file count outside the supported range")
        entries, seen, total = [], {}, 0
        for record in records:
            header, raw = record.split(b"\t", 1)
            mode, kind, oid, length = header.split()
            # Only the read-only localization probe may omit gitlinks. Solver
            # staging must still fail closed on an incomplete workspace.
            if omitted_gitlinks is not None and (mode, kind) == (b"160000", b"commit"):
                omitted_gitlinks.append(raw.decode("utf-8"))
                continue
            if kind != b"blob" or mode not in (b"100644", b"100755"):
                raise ValueError("Workspace needs separate handling for links or submodules")
            name = raw.decode("utf-8")
            _path(name, seen)
            size = int(length)
            total += size
            if not 0 <= size <= 32 * 1024**2 or total > 128 * 1024**2:
                raise ValueError("Workspace exceeds the offline staging limit")
            entries.append((name, int(mode, 8) & 0o777, oid, length))

        blobs = BytesIO(git("cat-file", "--batch", data=b"".join(e[2] + b"\n" for e in entries)))
        files = []
        for name, mode, oid, length in entries:
            if blobs.readline() != oid + b" blob " + length + b"\n":
                raise ValueError("Unexpected object in workspace")
            body = blobs.read(int(length))
            # Compare the raw bytes to the Git blob identity, including binary files.
            identity = sha1(b"blob " + length + b"\0" + body, usedforsecurity=False).hexdigest()
            if identity.encode() != oid or blobs.read(1) != b"\n":
                raise ValueError("Workspace blob mismatch")
            files.append((name, mode, body))
        if blobs.read(1):
            raise ValueError("Unexpected trailing objects")
        return files


def workspace_manifest(base, files):
    entries = [[name, mode, sha256(data).hexdigest()] for name, mode, data in files]
    return {"base": base, "files": len(files), "digest": sha256(canonical(entries)).hexdigest()}


def write_seed(path, files, packet):
    """Write one neutral archive. The caller retains the arm and receipt outside it."""
    with path.open("xb") as stream, tarfile.open(fileobj=stream, mode="w") as archive:
        for folder in ("home", "cache", "database", "workspace"):
            entry = tarfile.TarInfo(folder)
            entry.type, entry.mode = tarfile.DIRTYPE, 0o700
            archive.addfile(entry)

        def add(name, mode, data):
            entry = tarfile.TarInfo(name)
            entry.mode, entry.size = mode, len(data)
            archive.addfile(entry, BytesIO(data))

        add("input.json", 0o600, packet)
        for name, mode, body in files:
            add("workspace/" + name, mode, body)
    with path.open("rb") as stream:
        return file_digest(stream, "sha256").hexdigest()
