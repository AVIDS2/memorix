"""PC-relative estimates. Never rewrite a recorder timestamp, summary or receipt."""
from pathlib import Path
import json
import time

NS = 10**9


def boot_id():
    path = Path("/proc/sys/kernel/random/boot_id")
    try:
        return path.read_text().strip() or None
    except OSError:
        return None


def anchor(health, start, end, elapsed_ns):
    rtt = end - start
    midpoint = (start + end)//2
    valid = 0 <= rtt <= 5*NS and abs(rtt-elapsed_ns) <= 50_000_000
    offset = health["utc_ns"] - midpoint
    health.update(board_minus_host_s=round(offset/NS, 3), check_clock=not valid or abs(offset)>5*NS,
                  pc_midpoint_ns=midpoint, roundtrip_ns=elapsed_ns, stable_sample=valid)


def saved_anchor(boot, now):
    """Use only the private station's own same-boot PC sample."""
    try:
        value = json.loads((Path.home()/"memorix/data/pc-clock.json").read_text())
        if (boot and value["boot"] == boot and all(type(value[k]) is int for k in ("mono","pc","rtt"))
                and 0 <= now - value["mono"] <= 3600*NS and 0 <= value["rtt"] <= NS):
            return value
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return None


def window(report, health):
    meta = report["metadata"]
    if meta["source"] != "usb" or not meta.get("recorder_boot"):
        return {"state": "unanchored"}
    first, last = report.get("recorder_range_ns", (None, None))
    stored = meta.get("pc_anchor")
    if (stored and stored["boot"] == meta["recorder_boot"] and type(first) is int and type(last) is int
            and stored["mono"] <= first <= last <= stored["mono"]+3600*NS):
        delta = stored["pc"] - stored["mono"]
        return dict(state="recorded-pc-estimate", start_ns=first+delta, end_ns=last+delta,
                    ssh_half_rtt_ns=stored["rtt"]//2, wall_jumps=report.get("wall_jumps",0))
    if health.get("recorder_boot") != meta["recorder_boot"]:
        return {"state": "different-boot"}
    if not health.get("stable_sample"):
        return {"state": "unstable-host"}
    now = health.get("mono_ns")
    if not all(type(n) is int for n in (first,last,now)) or not 0 <= first <= last <= now:
        return {"state": "invalid-range"}
    # Avoid projecting arbitrarily far backwards through unknown drift or suspend.
    if now-first > 3600*NS:
        return {"state": "stale-anchor"}
    delta = health["pc_midpoint_ns"] - now
    return dict(state="pc-estimate", start_ns=first+delta, end_ns=last+delta,
                ssh_half_rtt_ns=health["roundtrip_ns"]//2,
                wall_jumps=report.get("wall_jumps",0))


def stamp():
    boot, mono = boot_id(), time.perf_counter_ns()
    sample = saved_anchor(boot,mono)
    return dict(recorder_boot=boot, mono_ns=mono, utc_ns=time.time_ns(),
                pc_estimate_ns=sample["pc"]+mono-sample["mono"] if sample else None)
