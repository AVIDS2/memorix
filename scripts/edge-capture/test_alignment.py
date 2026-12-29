"""Regression checks for bounded alignment and ambiguous frame associations."""
from pathlib import Path
from tempfile import TemporaryDirectory
import json
import subprocess
import sys
import unittest

from soak import packet
from edge_client import read, timeline, associate
from alignment import MS
from trigger import Monitor
from journal import Journal
import capture


class TestAlignment(unittest.TestCase):
    def setUp(self):
        tmp=TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path=Path(tmp.name)/'batch.db'

    def make(self, steps, limit=128, status='closed'):
        m=Monitor()
        j=Journal(self.path,dict(source='fixture'),limit)
        try:
            for t,code in steps:
                if isinstance(code,str):
                    j.append(m.observe(b'',t*MS,t*MS,code))
                else:
                    j.append(m.observe(code,t*MS,t*MS))
            j.append(m.observe(b'',t*MS,t*MS,'closed'),status)
        finally:
            j.close()
        return read(self.path)

    def normal(self):
        return timeline(self.make([(i*700,packet(i,700*i)) for i in range(4)]))

    def frame(self,r,seq,dt=10):
        return dict(session=r['session'],segment=0,seq=seq,frame=seq,
                    exposure_host_ns=str((seq*700+dt)*MS))

    def test_wrap_and_reconnect(self):
        r=timeline(self.make([(0,packet(0xffffffff,65400)),(700,packet(0,564)),
                              (800,'disconnect'),(1000,'reconnected'),
                              (1400,packet(0,0)),(2100,packet(1,700))]))
        self.assertEqual([x['reason'] for x in r['rows']],['anchor','aligned']*2)
        self.assertEqual(r['epochs'],2)
        self.assertEqual(r['abs_p95_ms'],0)
        self.assertEqual(associate(r,[dict(self.frame(r,1),segment=0)])['counts'],{'unknown-trigger':1})

    def test_banner_precedes_warmup_even_across_partial_reads(self):
        capture=self.make([(0,b"boot banner"),(100,packet(1,0)),(800,packet(2,700)),
                           (900,"disconnect"),(1100,"reconnected"),
                           (1200,b"xx"+packet(1,0)),(1900,packet(2,700))])
        audit=timeline(capture)
        self.assertEqual(audit["counts"],{"anchor":2,"aligned":2})
        self.assertEqual(audit["epochs"],2)
        self.assertEqual(capture["counts"]["discarded-bytes"],len(b"boot banner")+2)

    def test_noise_after_packet_still_breaks_alignment(self):
        r=timeline(self.make([(0,packet(1,0)+b"noise"),(700,packet(2,700)),(1400,packet(3,1400))]))
        self.assertEqual([x["reason"] for x in r["rows"]],["anchor","anchor","aligned"])

    def test_faults_and_quarantine(self):
        r=timeline(self.make([(0,packet(0,0)),(700,packet(1,700)),(1500,packet(2,1400)),
                              (2200,packet(3,2100)),(2900,packet(4,2800)+packet(5,3500)),
                              (3600,packet(6,4200)),(5000,packet(8,5600))]))
        self.assertEqual([x['reason'] for x in r['rows']],
                         ['anchor','aligned','jitter','aligned','aligned','clock','aligned','anchor'])
        self.assertEqual(r['abs_p95_ms'],100)

    def test_reject_unfinished_and_evicted(self):
        r=self.make([(i*700,packet(i,i*700)) for i in range(12)],8)
        with self.assertRaises(ValueError):
            timeline(r)
        with self.assertRaises(ValueError):
            timeline(dict(r,evicted=0,status='open'))

    def test_id_not_order_and_time_limits(self):
        r=self.normal()
        f=[self.frame(r,3,100),self.frame(r,1,0),self.frame(r,2,-1),self.frame(r,0),
           dict(self.frame(r,1),session='different')]
        result=associate(r,f)
        self.assertEqual([x['status'] for x in result['frames']],
                         ['paired','paired','outside-window','unsynchronized','foreign-session'])
        self.assertEqual(result['unpaired_triggers'],1)
        self.assertEqual(associate(r,[self.frame(r,2,101)])['counts'],{'outside-window':1})

    def test_conflicting_ids_reject_both(self):
        r=self.normal()
        a=self.frame(r,1)
        for b in (dict(a,frame=2),dict(a,seq=2),a):
            self.assertEqual(associate(r,[a,b])['counts'],{'duplicate':2})
        for b in (dict(a,seq=True),dict(a,frame=-1),dict(a,exposure_host_ns=2.0)):
            with self.assertRaises(ValueError):
                associate(r,[b])

    def test_exposure_error_bounds_and_missing_rows(self):
        r=self.normal()
        frames=[dict(self.frame(r,i,dt),uncertainty_ns=10*MS) for i,dt in enumerate((10,50,90),1)]
        self.assertTrue(associate(r,reversed(frames))["complete"])
        self.assertFalse(associate(r,[self.frame(r,i) for i in range(1,4)])["complete"])
        for i in (0,2):
            changed=frames.copy()
            changed[i]=dict(frames[i],uncertainty_ns=10*MS+1)
            result=associate(r,changed)
            self.assertFalse(result["complete"])
            self.assertEqual(result["counts"],{"paired":2,"uncertain":1})
            self.assertEqual(result["unpaired_lines"],[r["rows"][i+1]["line"]])
        for bound in (True,-1,1.5,None,"1"):
            with self.assertRaises(ValueError):
                associate(r,[dict(frames[0],uncertainty_ns=bound)])

    def test_two_packets_in_one_read_have_no_distinct_receipt_times(self):
        r=timeline(self.make([(0,packet(0,0)),(700,packet(1,700)+packet(2,1400))]))
        result=associate(r,[dict(self.frame(r,1),uncertainty_ns=1)])
        self.assertEqual(result["counts"],{"coalesced":1})
        self.assertFalse(result["complete"])

    def test_strict_cli_keeps_diagnostics_but_blocks_export(self):
        r=self.normal()
        f=self.path.with_suffix(".jsonl")
        out=self.path.with_suffix(".json")
        dest=self.path.parent/"export"
        frames=[json.dumps(dict(self.frame(r,i),uncertainty_ns=MS)) for i in range(1,4)]
        cmd=[sys.executable,"-B",capture.__file__,"inspect",str(self.path),"--frames",str(f),
             "--timeline",str(out),"--require-pairs","--export",str(dest)]
        f.write_text(frames[0])
        failed=subprocess.run(cmd,capture_output=True)
        self.assertNotEqual(failed.returncode,0)
        self.assertFalse(dest.exists())
        self.assertEqual(json.loads(out.read_bytes())["association"]["unpaired_triggers"],2)
        f.write_text("\n".join(frames))
        cmd[cmd.index(str(out))]=str(self.path.parent/"success.json")
        subprocess.run(cmd,check=True,capture_output=True)
        self.assertTrue((dest/"events.jsonl").exists())

    def test_cli_associates_without_overwrite(self):
        r=self.normal()
        f=self.path.with_suffix('.jsonl')
        f.write_text(json.dumps(self.frame(r,1)))
        out=self.path.with_suffix('.json')
        cmd=[sys.executable,'-B',capture.__file__,'inspect',str(self.path),'--frames',str(f)]
        self.assertNotEqual(subprocess.run(cmd,capture_output=True).returncode,0)
        cmd+=['--timeline',str(out)]
        subprocess.run(cmd,capture_output=True,check=True)
        first=out.read_bytes()
        self.assertEqual(json.loads(first)['association']['counts'],{'paired':1})
        self.assertNotEqual(subprocess.run(cmd,capture_output=True).returncode,0)
        self.assertEqual(out.read_bytes(),first)


if __name__=='__main__':
    unittest.main()
