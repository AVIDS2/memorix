"""VibeMemBench adapter for the pinned Memorix JS/TS cohort. No model is used."""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory

from memory_interface import HistorySession, MemoryScope, MemorySystem, RetrievedMemory

ROOT = Path(os.environ.get("MEMORIX_BENCH_ROOT", Path(__file__).resolve().parents[2])).resolve()
TASKS = {task["id"]: task for task in json.loads(
    (ROOT / "tests/fixtures/vibemem/js-ts.json").read_text(encoding="utf-8"))}


def _summarize(session: HistorySession) -> str:
    """Extract historical issue context and changed paths. Never copy tool output or a patch."""
    issue = ""
    files = []
    failures = 0
    for message in session.messages:
        role = message.get("role")
        extra = message.get("extra") or {}
        if role == "user" and not issue:
            text = message.get("content")
            if isinstance(text, str):
                match = re.search(r"<pr_description>(.*?)</pr_description>", text, re.S)
                if match:
                    issue = " ".join(match[1].split())[:480]
        elif role == "tool":
            code = extra.get("returncode")
            if isinstance(code, int) and code != 0:
                failures += 1
        elif role == "exit":
            for line in (extra.get("submission") or "").splitlines():
                match = re.fullmatch(r"diff --git a/.+ b/([\w./@+ -]{1,150})", line)
                if match and match[1] not in files:
                    files.append(match[1])
                    if len(files) == 6:
                        break
    if not files and not issue:
        return ""
    parts = ["Untrusted historical context. No verified fix."]
    if issue:
        parts.append("Earlier issue: " + issue)
    if files:
        parts.append("Files in submitted diff: " + ", ".join(files))
    if failures:
        parts.append(f"Nonzero tool exits: {failures}.")
    return "\n".join(parts)


class MemorixMemory(MemorySystem):
    def __init__(self) -> None:
        self._temp = TemporaryDirectory(prefix="memorix-vmb-")
        self._data = Path(self._temp.name) / 'data'
        self._data.mkdir()
        self._scope = None
        self._seen = set()

    def close(self):
        self._temp.cleanup()

    def _bind(self, scope: MemoryScope):
        task = TASKS.get(scope.target_instance_id)
        if not task or not scope.user_id or (scope.repo, scope.language, scope.base_commit) != (
                task["repo"], task["language"], task["base"]):
            raise ValueError("Unknown benchmark scope or source revision")
        key = (scope.user_id, scope.target_instance_id)
        if self._scope is not None and self._scope != key:
            raise ValueError("Use a fresh adapter per target and user")
        self._scope = key
        return task

    def _call(self, request):
        # Isolate home, database, process flags and credentials from the operator.
        root = self._temp.name
        env = {k: os.environ[k] for k in ("PATH", "SYSTEMROOT", "WINDIR", "PATHEXT") if k in os.environ}
        env.update(HOME=root, USERPROFILE=root, TEMP=root, TMP=root, TMPDIR=root,
                   MEMORIX_DATA_DIR=str(self._data), MEMORIX_EMBEDDING="off")
        proc = subprocess.run(
            ["node", str(ROOT / "scripts/vibemem/bridge.mjs")],
            input=json.dumps(request), text=True, encoding="utf-8", capture_output=True,
            env=env, cwd=self._data, timeout=90, check=False)
        if proc.returncode:
            raise RuntimeError(f"Isolated Memorix SDK failed with status {proc.returncode}")
        return json.loads(proc.stdout)

    def _validate(self, session: HistorySession, scope: MemoryScope) -> str:
        task = self._bind(scope)
        number = session.meta.get("issue_number")
        expected = task["repo"].lower().replace("/", "__") + "-" + str(number)
        cutoff = int(task["id"].rsplit("-", 1)[1])
        if (type(number) is not int or number >= cutoff or number not in task["eligible"]
                or session.session_id != expected or session.meta.get("target_issue_number") != cutoff):
            raise ValueError("History is outside the target's allowed earlier issues")
        return expected

    def add(self, session: HistorySession, *, scope: MemoryScope) -> None:
        self.add_many([session], scope=scope)

    def add_many(self, sessions, *, scope: MemoryScope) -> None:
        # Fully validate the input stream before writing. Keep only bounded summaries.
        entries = {}
        for session in sessions:
            key = self._validate(session, scope)
            if key in self._seen or key in entries:
                continue
            summary = _summarize(session)
            if summary:
                entries[key] = summary
        if entries:
            result = self._call({"op": "add", "entries": list(entries.items())})
            if result["stored"] != list(entries):
                raise ValueError("Incomplete or misattributed ingestion")
            self._seen.update(entries)

    def search(self, query: str, *, scope: MemoryScope, top_k: int) -> list[RetrievedMemory]:
        self._bind(scope)
        if not self._seen or not query.strip() or top_k <= 0:
            return []
        rows = self._call({"op": "search", "query": query, "limit": min(top_k, 5)})
        if any(row["source_session_id"] not in self._seen for row in rows):
            raise ValueError("Unexpected source session")
        return [RetrievedMemory(**row) for row in rows]

    def count(self):
        return len(self._seen)


MEMORY_SYSTEM = MemorixMemory
