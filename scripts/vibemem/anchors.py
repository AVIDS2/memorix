"""Post-hoc localization hint for an already selected history. No evaluator inputs."""
from pathlib import PurePosixPath
import re


def historical_locations(submission, sizes):
    path = None
    locations = []
    for line in submission.splitlines():
        if line.startswith("diff --git "):
            path = None
            match = re.fullmatch(r"diff --git a/(.+) b/([\w./@+-]{1,150})", line)
            if match and match[1] == match[2] and match[2] in sizes:
                candidate = PurePosixPath(match[2])
                if (not candidate.is_absolute() and ".." not in candidate.parts
                        and candidate.as_posix() == match[2] and candidate.suffix in (".js", ".ts", ".jsx", ".tsx")):
                    path = match[2]
        elif path and (match := re.match(r"@@ -\d+(?:,\d+)? \+(\d{1,7})(?:,\d+)? @@", line)):
            start = int(match[1])
            if 0 < start <= sizes[path]:
                locations.append((path, start))
                if len(locations) == 3:
                    break
    return locations


def augment(memory, task, history, files):
    from vmb_inputs import history_paths, load_history
    sizes = {name: data.count(b"\n") + 1 for name, _, data in files}
    notes = []
    for _, key, relative in history_paths(task):
        if not memory.startswith("Earlier issue " + key + "\n"):
            continue
        messages = load_history(history, relative)["messages"]
        for message in messages:
            if message.get("role") != "exit":
                continue
            submission = (message.get("extra") or {}).get("submission") or ""
            notes.extend(historical_locations(submission, sizes))
    hints = [f"{name}:{start}" for name, start in notes[:3] if name in memory]
    if not hints:
        return memory
    return memory + "Historical edit locations (approximate, check current code): " + ", ".join(hints) + "\n"
