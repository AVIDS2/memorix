"""One read-only sample per call. Never infer live readings from an old sample."""
import hashlib
import json
import math
import os
from pathlib import Path
import subprocess
import time

from board import health
from pull import remote
from station_clock import anchor


def measure(host, *, login=False):
    start = time.perf_counter_ns()
    wall = time.time_ns()
    try:
        sample = remote(host, "status", batch=not login) if host else health()
    except subprocess.TimeoutExpired:
        return {"link": "timeout"}
    except subprocess.CalledProcessError as exc:
        return {"link": {75: "busy", 255: "ssh-unavailable"}.get(exc.returncode, "probe-failed")}
    if host:
        anchor(sample, wall, time.time_ns(), time.perf_counter_ns()-start)
    return {"link": "online", "sample": sample}


def snapshot(result):
    if result["link"] != "online":
        return {"link": result["link"]}
    sample = result["sample"]
    free = sample["free_mib"]
    temp = sample.get("temperature_c")
    if type(free) is not int or free < 0 or (temp is not None and
            (type(temp) not in (int, float) or not math.isfinite(temp))):
        raise ValueError("Invalid hardware reading")
    boot = sample.get("recorder_boot")
    return dict(link="online", boot=hashlib.sha256(boot.encode()).hexdigest() if boot else None,
                storage="low" if free < 512 else "ok",
                clock="unchecked" if "check_clock" not in sample else
                ("check" if sample["check_clock"] else "ok"))


def check(host, device, environment, memory, *, login=False):
    result = measure(host, login=login)
    source = "ssh" if host else "local"
    state = snapshot(result)
    public = {"source": source, "device": device, "environment": environment, "link": state["link"]}
    if "sample" in result:
        public["readings"] = {k: result["sample"].get(k) for k in
                              ("arch", "uptime_s", "temperature_c", "free_mib", "board_minus_host_s")}
        public.update(storage=state["storage"], clock=state["clock"])
    if memory:
        request = dict(source=source, device=device, environment=environment, state=state)
        env = dict(os.environ, MEMORIX_EMBEDDING="off", MEMORIX_AUTO_UPDATE="off", MEMORIX_LLM="off")
        saved = subprocess.run(["node", str(Path(__file__).with_name("station_status.mjs")),
                                str(memory.resolve())], input=json.dumps(request), capture_output=True,
                               encoding="utf8", env=env, check=True, timeout=60)
        public["memory"] = json.loads(saved.stdout)
    return public
