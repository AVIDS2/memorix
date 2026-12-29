"""One-shot PC to N3 UTC check. --apply only in a coordinated idle window."""
import argparse
import json
import re
import shlex
import subprocess
import time

NS = 10**9

# Runs under the private venv. The only elevated operation is a fixed date command.
PROBE = r"""
import fcntl, json, os, subprocess, sys, time
from pathlib import Path

boot = Path('/proc/sys/kernel/random/boot_id').read_text().strip()
def sample():
    return dict(boot=boot, mono=time.monotonic_ns(), wall=time.time_ns())
def busy():
    def snapshot():
        rows = subprocess.check_output(['ps','-u',str(os.getuid()),'-o','pid=,ppid=,comm='],text=True)
        sessions, transfers = set(), {}
        for row in rows.splitlines():
            pid, parent, name = row.split(None,2)
            if int(pid)==os.getpid() or name in ('systemd','(sd-pam)','ps'):
                continue
            if name=='sshd':
                sessions.add(pid)
            elif name=='sftp-server':
                status=Path('/proc',pid,'status').read_text().splitlines()
                switches=[line for line in status if 'ctxt_switches:' in line]
                if len(switches)!=2 or not any(line.startswith('State:') and '(sleeping)' in line for line in status):
                    return None
                transfers[parent]=(pid,switches)
            else:
                return None
        return transfers if set(transfers)<=sessions and len(sessions-set(transfers))==1 else None
    # The file browser can stay connected long after a job ends. Only exempt
    # its paired SSH session when no I/O is happening. Recheck under flock.
    try:
        first=snapshot()
        if first is None:
            return True
        if first:
            time.sleep(.35)
        return first!=snapshot()
    except OSError:
        return True
if not sys.argv[1:]:
    print(json.dumps(dict(sample(),busy=busy())))
else:
    expected, diff, deadline = sys.argv[1:]
    with open('/tmp/memorix-station.lock','a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            sys.exit(75)
        if busy():
            sys.exit(75)
        s = sample()
        if boot != expected or s['mono'] > int(deadline) or abs(s['wall']-s['mono']-int(diff))<=5*10**9:
            sys.exit(76)
        target = s['mono']+int(diff)
        subprocess.run(['/usr/bin/sudo','-n','/usr/bin/date','-u','-s','@%d.%09d'%divmod(target,10**9)],
                       stdout=subprocess.DEVNULL,check=True,timeout=3)
        print(json.dumps(sample()))
"""


ANCHOR = r"""
import json, os, signal, tempfile, time
from pathlib import Path
signal.alarm(12)
boot = Path('/proc/sys/kernel/random/boot_id').read_text().strip()
print(boot, flush=True)
samples = []
for _ in range(5):
    if input().strip() != 'ping':
        raise ValueError('Invalid clock probe')
    samples.append(time.perf_counter_ns())
    print(samples[-1], flush=True)
point = json.loads(input())
if point['boot'] != boot or point['mono'] not in samples or not 0 <= point['rtt'] <= 10**9:
    raise ValueError('Invalid anchor')
with tempfile.NamedTemporaryFile(mode='w',dir='data',delete=False) as f:
    json.dump(point,f)
os.replace(f.name,'data/pc-clock.json')
print(json.dumps(point))
"""


def command(host, script, *args):
    if not re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_@.:-]*",host):
        raise ValueError("Expected SSH host")
    cmd = 'cd "$HOME/memorix" && exec .venv/bin/python -IB -c ' + shlex.join([script,*map(str,args)])
    return ["ssh","-T","-o","StrictHostKeyChecking=yes","-o","ConnectTimeout=5",
            "-o","ServerAliveInterval=4","-o","ServerAliveCountMax=2",host,cmd]


def save_anchor(host):
    # Remove SSH connection setup from the timing interval. Five pings, one private file.
    with subprocess.Popen(command(host,ANCHOR),stdin=subprocess.PIPE,stdout=subprocess.PIPE,
                          text=True,encoding="ascii") as child:
        boot = child.stdout.readline().strip()
        if not boot:
            raise RuntimeError("No board clock reply")
        samples = []
        origin = time.time_ns()-time.perf_counter_ns()
        for _ in range(5):
            start = time.perf_counter_ns()
            print("ping",file=child.stdin,flush=True)
            remote = int(child.stdout.readline())
            end = time.perf_counter_ns()
            samples.append(dict(boot=boot,mono=remote,pc=origin+(start+end)//2,rtt=end-start))
        best = min(samples,key=lambda s:s["rtt"])
        best["pc_resolution_ns"] = round(time.get_clock_info("time").resolution*NS)
        if not 0 < best["rtt"] <= NS or abs(time.time_ns()-time.perf_counter_ns()-origin)>50_000_000:
            raise RuntimeError("Unstable time source")
        print(json.dumps(best),file=child.stdin,flush=True)
        if json.loads(child.stdout.readline()) != best or child.wait(timeout=5):
            raise RuntimeError("Clock anchor not confirmed")
        return best


def ssh(host, *args):
    result = subprocess.run(command(host,PROBE,*args),stdout=subprocess.PIPE,timeout=15,check=True)
    return json.loads(result.stdout)


def measure(call):
    m = time.perf_counter_ns()
    start = time.time_ns()
    s = call()
    end = time.time_ns()
    elapsed = time.perf_counter_ns()-m
    if elapsed > 2*NS or end < start or abs(end-start-elapsed)>50_000_000:
        raise RuntimeError("Unstable PC clock or slow SSH. No reliable measurement.")
    mid = (start+end)//2
    return dict(s, pc_ns=mid, rtt_ms=round(elapsed/1e6,2),
                offset_s=round((s["wall"]-mid)/NS,3))


def sync(call, apply=False, reference=None):
    before = measure(call)
    result = dict(before=before, status="check-only")
    if abs(before["offset_s"]) <= 5:
        result.update(status="within-tolerance")
    elif before["busy"]:
        result.update(status="busy")
    elif apply:
        sample = reference() if reference else None
        if sample and sample["boot"] != before["boot"]:
            return dict(result,status="stale")
        offset = sample["pc"]-sample["mono"] if sample else before["pc_ns"]-before["mono"]
        measured = sample["mono"] if sample else before["mono"]
        try:
            changed = call(before["boot"],offset,measured+5*NS)
        except subprocess.CalledProcessError as exc:
            if exc.returncode not in (75,76):
                raise
            return dict(result,status="busy" if exc.returncode==75 else "stale")
        after = measure(call)
        ok = before["boot"] == changed["boot"] == after["boot"] and abs(after["offset_s"]) <= 2
        result.update(after=after,status="verified" if ok else "verify-failed")
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("host")
    actions = parser.add_mutually_exclusive_group()
    actions.add_argument("--apply",action="store_true",help="Use verified PC UTC while sensor is idle")
    actions.add_argument("--anchor",action="store_true",help="Save PC time for Memorix only, even during sensor use")
    args = parser.parse_args()
    report = sync(lambda *a:ssh(args.host,*a),args.apply,lambda:save_anchor(args.host))
    if args.anchor:
        report["memorix_anchor"] = save_anchor(args.host)
    print(json.dumps(report,indent=2))
    if args.apply and report["status"] not in ("within-tolerance","verified"):
        raise SystemExit(75 if report["status"]=="busy" else 1)
