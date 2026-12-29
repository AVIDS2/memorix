"""Evidence for sensor trigger association. The recorded monotonic clock is authoritative here."""
from collections import Counter, defaultdict, deque
import json
from statistics import median_low

MS = 1_000_000
HISTORY = 16
MAX_JITTER = 50 * MS
MAX_EXPOSURE = 100 * MS


def timeline(capture):
    """Causal clock audit. Never extrapolate across an outage, untrusted ID or invalid packet."""
    if capture['status'] != 'closed' or capture['evicted']:
        raise ValueError('Need a complete, closed trigger batch')
    offsets = deque(maxlen=HISTORY)
    prev = None
    elapsed = 0
    epoch = 0
    rows = []
    errors = []
    last_host = None
    for line, e in enumerate(capture['events'], 1):
        kind, host = e['kind'], e['host_ns']
        if type(host) is not int or host < 0 or last_host is not None and host < last_host:
            raise ValueError('Invalid monotonic time')
        last_host = host
        if kind in ('seq-wrap','tick-wrap','wall-rollback'):
            continue
        if kind not in ('ready','warmup'):
            prev = None
            offsets.clear()
            continue
        ok = False
        residual = None
        reason = 'anchor'
        if prev and kind == 'ready' and e['segment']==prev['segment']:
            delta = (e['tick16_ms']-prev['tick16_ms']) & 65535
            interval = host-prev['host_ns']
            if e['seq'] != (prev['seq']+1) % (2**32):
                reason = 'sequence'
            elif not 0 < delta < 32768 or not 100*MS <= interval <= 3000*MS:
                reason = 'clock'
            else:
                elapsed += delta*MS
                residual = host - (elapsed + median_low(offsets))
                errors.append(abs(residual))
                ok = abs(residual) <= MAX_JITTER
                reason = 'aligned' if ok else 'jitter'
        if not ok:
            epoch += 1
            elapsed = 0
            offsets.clear()
        offsets.append(host-elapsed)
        prev = e
        rows.append(dict(line=line,segment=e['segment'],seq=e['seq'],host_ns=str(host),
                         epoch=epoch,reason=reason,aligned=ok,
                         residual_ms=None if residual is None else round(residual/MS,6)))
    return dict(version=1,source=capture['metadata']['source'],session=capture['metadata']['session'],
                ready=sum(e["kind"] == "ready" for e in capture["events"]),
                digest=capture['digest'],clock='host-monotonic',epochs=epoch,
                counts=dict(Counter(r['reason'] for r in rows)),samples=len(errors),
                abs_p95_ms=round(sorted(errors)[(len(errors)*95-1)//100]/MS,6) if errors else None,
                rows=rows)


def read_frames(path):
    if path.stat().st_size>4*1024*1024:
        raise ValueError('Frame index exceeds 4 MiB')
    with path.open(encoding='utf8') as f:
        for i,line in enumerate(f,1):
            if i>32768 or len(line)>1024:
                raise ValueError('Frame index too large')
            yield json.loads(line)


def associate(report, frames):
    """Require an explicit trigger reference and a shared monotonic domain, never nearest arrival."""
    triggers = defaultdict(list)
    received = Counter(row["host_ns"] for row in report["rows"])
    for row in report['rows']:
        triggers[row['segment'],row['seq']].append(row)
    used=Counter()
    claims=Counter()
    pending=[]
    for f in frames:
        if not isinstance(f,dict) or set(f)-{"uncertainty_ns"}!={'session','segment','seq','frame','exposure_host_ns'}:
            raise ValueError('Expected session, segment, seq, frame and exposure_host_ns')
        uncertainty = f.get("uncertainty_ns", 0)
        if type(uncertainty) is not int or not 0 <= uncertainty <= 2**63-1:
            raise ValueError("Use nonnegative integer uncertainty_ns")
        if not isinstance(f['session'],str) or any(type(f[k]) is not int or f[k]<0 for k in ('frame','segment','seq')):
            raise ValueError('Invalid frame reference')
        stamp=f['exposure_host_ns']
        if not isinstance(stamp,str) or not stamp.isascii() or not stamp.isdigit() or len(stamp)>19:
            raise ValueError('Use a decimal string in host monotonic nanoseconds')
        item=dict(frame=f['frame'],segment=f['segment'],seq=f['seq'])
        if "uncertainty_ns" in f:
            item["uncertainty_ns"] = uncertainty
        if f['session']!=report['session']:
            item['status']='foreign-session'
        else:
            used[f['frame']]+=1
            key=(f['segment'],f['seq'])
            claims[key]+=1
            matches=triggers.get(key,[])
            if len(matches)!=1:
                item['status']='ambiguous' if matches else 'unknown-trigger'
            elif not matches[0]['aligned']:
                item['status']='unsynchronized'
            elif received[matches[0]["host_ns"]] > 1:
                item['status']='coalesced'
            else:
                dt=int(stamp)-int(matches[0]['host_ns'])
                if not 0 <= dt <= MAX_EXPOSURE:
                    item["status"]="outside-window"
                elif dt-uncertainty < 0 or dt+uncertainty > MAX_EXPOSURE:
                    item["status"]="uncertain"
                else:
                    item["status"]="paired"
                item['delta_ms']=round(dt/MS,6)
        pending.append(item)
    for item in pending:
        key=(item['segment'],item['seq'])
        if item['status']!='foreign-session' and (used[item['frame']]>1 or claims[key]>1):
            item['status']='duplicate'
    counts=Counter(r['status'] for r in pending)
    paired = {(r["segment"], r["seq"]) for r in pending if r["status"]=="paired"}
    missing = [r["line"] for r in report["rows"] if r["aligned"] and (r["segment"],r["seq"]) not in paired]
    complete = (bool(paired) and not missing and len(paired)==len(pending)==report.get("ready")
                and all("uncertainty_ns" in item for item in pending))
    return dict(counts=dict(counts),unpaired_triggers=len(missing),unpaired_lines=missing,
                complete=complete, frames=pending)
