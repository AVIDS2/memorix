"""Evidence checks for the G1 Dex1 color task. Never infer a physical root cause."""
import math
from datetime import datetime, timezone, timedelta

from recordings import CAMERA, SIGNS, TASK, digest, require

RULES = "color-arrangement/v1"
MODELS = {f"{TASK}/phase{p}" for p in range(3)}
STAGES = ("red_rightmost", "green_middle", "yellow_leftmost")


def number(value):
    return type(value) in (int, float) and math.isfinite(value)


def diagnose(item, rows):
    start = datetime.fromisoformat(item["started_utc"])
    require(start.tzinfo == timezone.utc and start.strftime("%Y%m%dT%H%M%SZ") == item["episode_id"][:16],
            "Episode clock and ID disagree")
    previous = -1
    camera = None
    contacts = releases = interventions = frames = 0
    timeline = []
    for i, row in enumerate(rows):
        ms, phase, sign = row["ms"], row["ph"], row["sign"]
        require(type(row["t"]) is int and row["t"] == i and number(ms) and ms >= 0 and ms > previous,
                f"Missing, duplicate or unordered step {i}")
        previous = ms
        require(type(phase) is int and phase in (0, 1, 2) and sign in SIGNS and
                type(row["itv"]) is bool and row["model"] in MODELS,
                f"Unsupported control fields at {i}")
        grip = [row[k] for k in ("lcmd", "lmeas", "rcmd", "rmeas")]
        require(all(map(number, grip)), f"Invalid gripper data at {i}")
        goal = row["subgoals"]
        score = goal["achieved_points"]
        require(number(score) and goal["total_points"] == 100 and 0 <= score <= 100,
                f"Invalid score at {i}")
        require(isinstance(row["frames"], dict), f"Invalid frames at {i}")
        require(all(stage["status"] in ("achieved", "not_started", "in_progress")
                    for stage in goal["stages"]), f"Unknown stage status at {i}")
        if CAMERA in row["frames"]:
            require(isinstance(row["frames"][CAMERA], str) and row["frames"][CAMERA], "Invalid camera reference")
            camera = i
            frames += 1
        contacts += sign == "CONTACT_VERIFIED"
        releases += sign == "PLACE_AND_RELEASE"
        interventions += row["itv"]
        timeline.append(dict(t=i, ms=ms, phase=phase, model=row["model"], sign=sign, score=score, grip=grip,
                             camera=camera, intervention=row["itv"]))

    require(frames == item["frames"], "Manifest frame count mismatch")
    require([s["id"] for s in goal["stages"]] == list(STAGES), "Unexpected stage layout")
    pending = [s["id"] for s in goal["stages"] if s["status"] != "achieved"]
    first = next(x["t"] for x in timeline if x["score"] == score)
    # The same score can appear before a subsequent regression. Use the final plateau.
    plateau = 1 + max((x["t"] for x in timeline if x["score"] != score), default=-1)
    if len(rows) < 4 and not contacts and not score:
        finding = "short-probe"
    elif score == 100 and not contacts:
        finding = "score-without-contact"
    elif score == 100 and (pending or not releases or not frames or interventions):
        finding = "insufficient-evidence"
    elif score < 100 and pending:
        finding = "unfinished"
    elif score == 100:
        finding = "reported-complete"
    else:
        finding = "inconsistent-stages"
    duration = timedelta(milliseconds=rows[-1]["ms"])
    summary = dict(episode=item["episode_id"], task=TASK, rules=RULES,
                   started=start.isoformat(), ended=(start + duration).isoformat(),
                   steps=len(rows), frames=frames, score=score, contactSteps=contacts,
                   releaseSteps=releases, interventions=interventions, pending=pending,
                   firstFinalScore=first, plateau=plateau, finding=finding,
                   fingerprint=digest([item["episode_id"], item["started_utc"], rows]))
    return summary, timeline
