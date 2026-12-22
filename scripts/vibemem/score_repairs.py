"""Score a complete local AI-reviewed cohort independently of the human protocol."""
import argparse
from collections import Counter
import json
from hashlib import sha256
from pathlib import Path
import re

from ai_repair import ARMS, schedule
from evaluate_repairs import KEYS, JEST, MOCHA, command
from vmb_inputs import canonical

# These projects have known unrelated failures in the broad command.
REDUCED = {7, 8, 10, 13, 17, 20}


def passed_tests(i, out, err):
    if i == 2:
        match = re.search(r'total\s+\.+ (\d+)/(\d+)', out)
        return int(match[1]) if match and match[1] == match[2] else 0
    if i == 20:
        match = re.search(r'(\d+) tests passed', err)
        return int(match[1]) if match and '✖' not in err else 0
    if i in MOCHA:
        pos = out.index('{\n  "stats"')
        stats = json.loads(out[pos:])['stats']
        return stats['passes'] if stats['failures'] == 0 else 0
    if i in JEST or i == 12:
        pos = out.index('{"numFailed') if i == 18 else 0
        data = json.loads(out[pos:])
        if data.get('success', True) and not data['numFailedTests'] and not data['numFailedTestSuites']:
            return data['numPassedTests']
        return 0
    raise ValueError(i)


def passing_names(path, i):
    """Keep duplicate titles. TAP classic and AVA have only summary scoring here."""
    if i in (2, 20):
        return None
    out = path.with_suffix('.out').read_text(encoding='utf-8', errors='replace')
    if i in MOCHA:
        data = json.loads(out[out.index('{\n  "stats"'):])
        return Counter(test['fullTitle'] for test in data['passes'])
    data = json.loads(out[out.index('{"numFailed'):] if i == 18 else out)
    return Counter((suite['name'], test.get('fullName', test['title']))
                   for suite in data['testResults'] for test in suite['assertionResults']
                   if test['status'] == 'passed')


def result(path, i):
    state = json.loads(path.read_bytes())
    if not isinstance(state.get('code'), int) or not 0 <= state['code'] < 124:
        raise ValueError(f'Invalid execution: {path.name}')
    out, err = [path.with_suffix(ext).read_bytes() for ext in ('.out', '.err')]
    if (len(out), len(err)) != (state['stdout'], state['stderr']):
        raise ValueError('Truncated evidence')
    n = passed_tests(i, out.decode(errors='replace'), err.decode(errors='replace')) if not state['code'] else 0
    if not state['code'] and n <= 0:
        raise ValueError(f'No successful tests: {path.name}')
    return state['code'], n


def score(data, controls, runs, follow_up=False):
    rows = []
    ledger = json.loads((data.parent / "solvers/ledger.json").read_bytes())
    if follow_up:
        ledger += json.loads((data.parent / "solvers/follow-up.json").read_bytes())
    assignments = {(row["index"], row["batch"]): row for row in ledger}
    expected = len(KEYS) * (5 if follow_up else 4)
    if len(assignments) != expected or len(ledger) != expected:
        raise ValueError('Incomplete or duplicate assignments')
    for i, key in enumerate(KEYS):
        def find(dirs, name):
            for folder in dirs:
                if (folder / name).is_file():
                    return folder / name
            raise ValueError(f'Missing result: {name}')

        base, _ = result(find(controls, f'{i}-base.json'), i)
        reference = find(controls, f'{i}-reference.json')
        ref, count = result(reference, i)
        if not base or ref:
            raise ValueError(f'Controls failed for {key}')
        names = passing_names(reference, i)
        if names is not None and sum(names.values()) != count:
            raise ValueError(f'Incomplete reference test identities for {key}')
        arms = {}
        for group in range(5 if follow_up else 4):
            batch, arm = schedule(i, group)
            name = f'{i}-{batch}.json'
            proposal = json.loads((data / name).read_bytes())
            if (proposal['id'], proposal['batch'], proposal['arm']) != (key, batch, arm) or not proposal['changes']:
                raise ValueError(f'Wrong proposal for {name}')
            assignment = assignments[i, batch]
            if any(proposal.get(k) != v for k, v in assignment.items()):
                raise ValueError(f'Proposal differs from dispatch for {name}')
            log = find(runs, name)
            status, tests = result(log, i)
            if not status and names is not None and names - passing_names(log, i):
                raise ValueError(f'Missing reference test identities in {name}')
            arms[arm] = dict(batch=batch, tokens=proposal['tokens'], input=proposal['input'],
                             patch=sha256(canonical(proposal['changes'])).hexdigest(),
                             exit=status, passed=tests if status == 0 else None,
                             solved=status == 0 and tests >= count)
        rows.append(dict(id=key, reduced=i in REDUCED, command=command(i), baseExit=base,
                         referencePassed=count, arms=arms))
    totals = {}
    for arm in (*ARMS, 'anchored') if follow_up else ARMS:
        pairs = [(r['arms'][arm]['solved'], r['arms']['off']['solved']) for r in rows]
        same = [r for r in rows if r['arms'][arm]['input'] == r['arms']['off']['input']]
        totals[arm] = dict(identicalToOff=len(same),
                           differentOutcomes=sum(t['arms'][arm]['solved'] != t['arms']['off']['solved'] for t in same),
                           solved=sum(a for a, _ in pairs), wins=pairs.count((True, False)),
                           losses=pairs.count((False, True)), tokens=sum(r['arms'][arm]['tokens'] for r in rows))
    return dict(protocol='local-ai-reviewed-v1', totals=totals, tasks=rows)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('data', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--controls', nargs='+', type=Path, required=True, help='Newest calibrated directory first')
    parser.add_argument('--runs', nargs='+', type=Path, required=True, help='Chronological, first attempt counts')
    parser.add_argument('--follow-up', action='store_true')
    args = parser.parse_args()
    report = score(args.data, args.controls, args.runs, args.follow_up)
    with args.output.open('x', encoding='utf-8') as stream:
        json.dump(report, stream, indent=2)
        stream.write('\n')
    print(report['totals'])
