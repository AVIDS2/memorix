"""Recheck local USB summaries, then inject a *synthetic* later fault. No hardware."""
import argparse
from copy import deepcopy
import hashlib
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2]/"clients"/"edge_capture"))
from capture import publish


def check(reports, out):
    out.mkdir()
    first, clean = reports
    if not (first.get("resumed_ready") is None and clean.get("resumed_ready",0) >= 2
            and first["digest"] != clean["digest"] and
            first["recorder_range_ns"][1] < clean["recorder_range_ns"][0]):
        raise ValueError("Expected noisy then verified records")
    def ingest(record):
        return publish(record, out/"memory")

    def simulated(n, boot=None):
        probe=deepcopy(first)
        probe["digest"]=hashlib.sha256(f"synthetic fault {n}".encode()).hexdigest()
        probe["metadata"]["session"]=probe["digest"][:32]
        if boot:
            probe["metadata"]["recorder_boot"]=boot
        base=clean["recorder_range_ns"][1]+n*10**10
        probe["recorder_range_ns"]=[base,base+10**9]
        return ingest(probe).get("diagnostic")

    ingest(first)
    saved=ingest(clean)
    if saved.get("diagnostic") or not saved["inserted"] or ingest(clean)["inserted"]:
        raise ValueError("Unverified source or duplicate")
    hit=simulated(1)
    if (not hit or hit["sourceId"]!=saved["id"] or hit["resumedReady"]!=clean["resumed_ready"]
            or simulated(2) or simulated(3,"other-boot")):
        raise ValueError("Fault advice verification failed")
    return dict(usbRecords=2, syntheticQueries=3, precedent=hit,
                noisySourceRejected=True, failedRetrySuppressed=True, duplicateRejected=True)


if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("summaries",type=Path)
    parser.add_argument("out",type=Path)
    args=parser.parse_args()
    result=check(json.loads(args.summaries.read_bytes()),args.out)
    (args.out/"result.json").write_text(json.dumps(result,indent=2)+"\n",encoding="utf8")
    print(json.dumps(result))
