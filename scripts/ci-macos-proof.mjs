// PRs test GitHub's merge commit. A squash merge changes its commit ID,
// so compare the complete checked-out tree, including CI and lockfiles.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function verifiedMacJob(api, repo, sha, tree) {
  if (!/^[a-f0-9]{40}$/.test(tree)) return;
  const pr = api(`commits/${sha}/pulls`).find(p =>
    p.merged_at && p.merge_commit_sha === sha && p.base.ref === 'main'
    && p.head.repo?.full_name === repo);
  if (!pr) return;
  const runs = api(`actions/workflows/ci.yml/runs?event=pull_request&head_sha=${pr.head.sha}&per_page=1`);
  const run = runs.workflow_runs[0];
  if (run?.conclusion !== 'success' || run.head_sha !== pr.head.sha || run.event !== 'pull_request') return;
  const { jobs } = api(`actions/runs/${run.id}/jobs`);
  return jobs.find(job =>
    job.name === `test (macos-latest, 22) [${tree}]` && job.conclusion === 'success'
    && job.steps.some(step => step.name === 'Run npm test' && step.conclusion === 'success'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { GITHUB_REPOSITORY: repo, GITHUB_SHA: sha, GITHUB_STEP_SUMMARY, GITHUB_OUTPUT } = process.env;
  const tree = process.argv[2];
  const api = path => JSON.parse(execFileSync('gh', ['api', `repos/${repo}/${path}`],
    { encoding: 'utf8', timeout: 15000, maxBuffer: 4 * 1024 * 1024 }));
  let job;
  try {
    job = verifiedMacJob(api, repo, sha, tree);
  } catch {
    console.log('Could not verify the preceding PR. Running the full matrix.');
  }
  const summary = job
    ? `[macOS passed on the identical tree](${job.html_url}) · ${tree}`
    : 'No matching successful PR result. Running macOS on this commit.';
  console.log(summary);
  appendFileSync(GITHUB_STEP_SUMMARY, summary + '\n');
  if (job) appendFileSync(GITHUB_OUTPUT, 'mac=verified\n');
}
