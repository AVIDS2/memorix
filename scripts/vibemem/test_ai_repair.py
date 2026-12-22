"""Regression tests for the local AI-review experiment, with no target code."""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from ai_repair import ARMS, schedule, selections
from evaluate_repairs import KEYS, command
from score_repairs import passed_tests, passing_names, result, score


class RepairTest(unittest.TestCase):
    def test_rotation(self):
        batches = {}
        for i in range(len(KEYS)):
            self.assertEqual({schedule(i, g)[1] for g in range(4)}, set(ARMS))
            for group in range(4):
                batch, arm = schedule(i, group)
                self.assertNotIn(i, batches.setdefault(batch, set()))
                batches[batch].add(i)
            self.assertTrue(command(i))
        self.assertEqual([len(v) for v in batches.values()], [7] * 12)
        self.assertNotIn('reviewed', ARMS)

    def test_reviewer_assignments(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            for i, reviewer in enumerate('abc'):
                (root / f'review{reviewer}.json').write_text(json.dumps({k: [] for k in KEYS[i::3]}))
            self.assertEqual(set(selections(root)), set(KEYS))
            (root / 'reviewc.json').write_text('{}')
            with self.assertRaisesRegex(ValueError, 'Incomplete'):
                selections(root)
            (root / 'reviewc.json').write_text(json.dumps({KEYS[0]: []}))
            with self.assertRaisesRegex(ValueError, 'Overlapping'):
                selections(root)

    def test_success_requires_output(self):
        with TemporaryDirectory() as tmp:
            f = Path(tmp) / '0-base.json'
            f.write_text('{"code":0,"stdout":0,"stderr":0}')
            for ext in ('.err', '.out'):
                f.with_suffix(ext).write_bytes(b'')
            with self.assertRaises(ValueError):
                result(f, 2)
            f.write_text('{"code":124,"stdout":0,"stderr":0}')
            with self.assertRaisesRegex(ValueError, 'Invalid execution'):
                result(f, 2)
            f.write_text('{"code":1,"stdout":10,"stderr":0}')
            with self.assertRaisesRegex(ValueError, 'Truncated'):
                result(f, 2)

    def test_reporters(self):
        self.assertEqual(passed_tests(2, 'total ..... 3/4', ''), 0)
        self.assertEqual(passed_tests(2, 'total ..... 4/4', ''), 4)
        self.assertEqual(passed_tests(20, '', '  12 tests passed'), 12)
        self.assertEqual(passed_tests(20, '', '✖  12 tests passed'), 0)
        self.assertEqual(passed_tests(6, 'log\n{\n  "stats":{"passes":3,"failures":0}}', ''), 3)
        self.assertEqual(passed_tests(8, '{"numFailedTests":0,"numFailedTestSuites":1}', ''), 0)

    def test_passing_names_preserve_multiplicity(self):
        with TemporaryDirectory() as tmp:
            log = Path(tmp) / '6-base.out'
            log.write_text(json.dumps({'stats': {}, 'passes': [{'fullTitle': 'same'}] * 2}, indent=2))
            self.assertEqual(passing_names(log, 6), {'same': 2})
            self.assertIsNone(passing_names(log, 2))

    def test_published_cohort(self):
        fixture = Path(__file__).resolve().parents[2] / 'tests/fixtures/vibemem/ai-repairs.json'
        report = json.loads(fixture.read_bytes())
        self.assertEqual([r['id'] for r in report['tasks']], KEYS)
        arms = (*ARMS, 'anchored')
        self.assertEqual(set(report['totals']), set(arms))
        for i, row in enumerate(report['tasks']):
            self.assertEqual(row['command'], command(i))
            self.assertGreater(row['baseExit'], 0)
            self.assertGreater(row['referencePassed'], 0)
            self.assertEqual(set(row['arms']), set(arms))
            for group in range(5):
                batch, arm = schedule(i, group)
                entry = row['arms'][arm]
                self.assertEqual(entry['batch'], batch)
                self.assertEqual(entry['solved'], entry['exit'] == 0 and
                                 entry['passed'] >= row['referencePassed'])
                self.assertTrue(0 <= entry['tokens'] <= 600)
                self.assertEqual(entry['tokens'] == 0, entry['input'] == row['arms']['off']['input'])
                for key in ('patch', 'input'):
                    self.assertRegex(entry[key], '^[a-f0-9]{64}$')
        for arm in arms:
            attempts = [t['arms'][arm] for t in report['tasks']]
            totals = report['totals'][arm]
            self.assertEqual(sum(r['solved'] for r in attempts), totals['solved'])
            self.assertEqual(sum(r['tokens'] for r in attempts), totals['tokens'])
            self.assertEqual(totals['wins'] - totals['losses'],
                             totals['solved'] - report['totals']['off']['solved'])

    def test_incomplete_runs_cannot_score(self):
        with TemporaryDirectory() as tmp:
            (Path(tmp) / 'solvers').mkdir()
            (Path(tmp) / 'solvers/ledger.json').write_text('[]')
            with self.assertRaisesRegex(ValueError, 'Incomplete'):
                score(Path(tmp) / 'private', [Path(tmp)], [Path(tmp)])


if __name__ == '__main__':
    unittest.main()
