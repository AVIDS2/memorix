"""Opt-in transient user service test. Uses no board, user data or serial port."""
from pathlib import Path
import subprocess
import sys
import time


def worker():
    from endurance import watchdog
    pulse = watchdog()
    start = time.monotonic()
    while time.monotonic()-start < 5:
        pulse()
        time.sleep(.1)
    print("loop survived", flush=True)
    time.sleep(8)
    raise AssertionError("Watchdog failed to intervene")


def check():
    script = Path(__file__).resolve()
    result = subprocess.run([
        "systemd-run","--user","--collect","--pipe","--wait","--same-dir",
        "-p","WatchdogSec=2","-p","NotifyAccess=main","-p","LimitCORE=0",
        "-p","WatchdogSignal=SIGKILL",sys.executable,"-B",str(script),"--worker"
    ], cwd=script.parent, capture_output=True, text=True, timeout=20)
    if not result.returncode or "loop survived" not in result.stdout or "result: watchdog" not in result.stderr.lower():
        raise RuntimeError(result.stdout+result.stderr)
    print(result.stdout,result.stderr)


if __name__=="__main__":
    if sys.argv[1:]==["--worker"]:
        worker()
    else:
        check()
