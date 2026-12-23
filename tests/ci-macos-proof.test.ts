import { describe, expect, it } from 'vitest';
import { verifiedMacJob } from '../scripts/ci-macos-proof.mjs';

const tree = 'a'.repeat(40);
const repo = 'owner/project';

function fixture() {
  const pr = { merged_at: '2026-01-02', merge_commit_sha: 'merge', base: { ref: 'main' },
    head: { repo: { full_name: repo }, sha: 'head' } };
  const run = { id: 123, event: 'pull_request', head_sha: 'head', conclusion: 'success' };
  const job = { name: `test (macos-latest, 22) [${tree}]`, conclusion: 'success',
    steps: [{ name: 'Run npm test', conclusion: 'success' }] };
  const responses = new Map<string, unknown>([
    ['commits/merge/pulls', [pr]],
    ['actions/workflows/ci.yml/runs?event=pull_request&head_sha=head&per_page=1', { workflow_runs: [run] }],
    ['actions/runs/123/jobs', { jobs: [job] }],
  ]);
  const check = (source = tree) => verifiedMacJob((key: string) => responses.get(key), repo, 'merge', source);
  return { pr, run, job, check };
}

describe('macOS CI result reuse', () => {
  it('requires an exact tested tree and a successful test step', () => {
    const { check, job } = fixture();
    expect(check()).toBe(job);
    expect(check('b'.repeat(40))).toBeUndefined();
    job.steps[0].conclusion = 'skipped';
    expect(check()).toBeUndefined();
    job.steps[0].conclusion = 'success';
    job.conclusion = 'cancelled';
    expect(check()).toBeUndefined();
  });

  it('rejects unrelated merges, forks and unsuccessful or manual runs', () => {
    const { pr, run, check } = fixture();
    run.conclusion = 'failure';
    expect(check()).toBeUndefined();
    run.conclusion = 'success';
    run.event = 'workflow_dispatch';
    expect(check()).toBeUndefined();
    run.event = 'pull_request';
    pr.merge_commit_sha = 'different';
    expect(check()).toBeUndefined();
    pr.merge_commit_sha = 'merge';
    pr.head.repo.full_name = 'fork/project';
    expect(check()).toBeUndefined();
  });
});
