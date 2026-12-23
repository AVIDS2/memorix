import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(__dirname, '..');
const internalWorkspaces = [
  'packages/ai/package.json',
  'packages/agent-core/package.json',
  'packages/tui/package.json',
  'packages/memcode/package.json',
];

describe('release contract', () => {
  it('keeps implementation workspaces private', async () => {
    for (const workspace of internalWorkspaces) {
      const manifest = JSON.parse(await readFile(path.join(repoRoot, workspace), 'utf-8')) as { private?: boolean };
      expect(manifest.private, workspace).toBe(true);
    }
  });

  it('publishes only the supported root package', async () => {
    const workflow = await readFile(path.join(repoRoot, '.github', 'workflows', 'publish.yml'), 'utf-8');
    expect(workflow).toContain('npm publish --provenance --access public');
    expect(workflow).not.toContain('npm publish --access public --ignore-scripts');
    expect(workflow).toContain('npm audit signatures');
    expect(workflow).toContain('npm view "memorix@$version" version');
    expect(workflow).toContain('expected_ref="refs/tags/v${version}"');
    expect(workflow).toContain('Wait for npm package visibility');
    expect(workflow).toContain('actions/checkout@v7');
    expect(workflow).toContain('actions/setup-node@v7');
    expect(workflow).not.toContain('npm publish --workspace @memorix/');
  });

  it('keeps CI actions on the tested release tags', async () => {
    const workflow = await readFile(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf-8');
    expect(workflow).toContain('actions/checkout@v7');
    expect(workflow).toContain('actions/setup-node@v7');
  });

  it('does not mutate release metadata during npm publish', async () => {
    const packageJson = JSON.parse(await readFile(path.join(repoRoot, 'package.json'), 'utf-8')) as {
      scripts?: { prepublishOnly?: string };
    };
    expect(packageJson.scripts?.prepublishOnly).toBe(
      'npm run check:mcp-registry && npm run check:plugin-release && npm audit signatures && npm run build && npm test',
    );
    expect(packageJson.scripts?.prepublishOnly).not.toContain('sync:mcp-registry');
    expect(packageJson.scripts?.prepublishOnly).not.toContain('sync:plugin-release');
  });

  it('links the bilingual header badges to the matching public listings', async () => {
    for (const readme of ['README.md', 'README.zh-CN.md']) {
      const content = await readFile(path.join(repoRoot, readme), 'utf-8');
      const header = content.split('\n---')[0];
      for (const [badge, url] of [
        ['registry', 'https://registry.modelcontextprotocol.io/?q=io.github.AVIDS2%2Fmemorix'],
        ['glama', 'https://glama.ai/mcp/servers/AVIDS2/memorix'],
        ['context7', 'https://context7.com/avids2/memorix'],
      ]) {
        expect(header).toContain(`<a href="${url}"><img src="assets/tags/link-${badge}.svg"`);
      }
      expect(content).toContain('https://mcptoplist.com/badge/io.github.AVIDS2%2Fmemorix.svg');
      expect(content).toContain('https://mcptoplist.com/server/io.github.AVIDS2%2Fmemorix');
      expect(content).not.toContain('registry.modelcontextprotocol.io/v0/servers?search=');
      expect(content).not.toContain('api.star-history.com');
      expect(content).toContain('https://github.com/AVIDS2/memorix/stargazers');
      expect(content).toContain('https://mem.rglens.com/metrics/star-history-light.svg');
      expect(content).toContain('https://mem.rglens.com/metrics/star-history-dark.svg');
      expect(content).not.toContain('assets/star-history-light.svg');
      expect(content).not.toContain('assets/star-history-dark.svg');
    }
  });

  it('keeps star metrics outside the release PR workflow', async () => {
    await expect(readFile(path.join(repoRoot, '.github', 'workflows', 'star-history.yml'), 'utf-8')).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});
