import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getAgentIntegrationEntries, getSetupAgentTargets } from '../src/integrations/registry.js';
import { countToolsInProfile } from '../src/server/tool-profile.js';

const root = resolve(__dirname, '..');
const read = (file: string) => readFileSync(resolve(root, file), 'utf8');
const readmes = ['README.md', 'README.zh-CN.md'];

// Only scan ordinary inline links and explicit HTML attributes outside code samples.
const prose = (file: string) => read(file).replace(/^\x60{3}.*?^\x60{3}\s*$/gms, '');
function headings(file: string) {
  const body = prose(file);
  const ids = new Set(Array.from(body.matchAll(/\b(?:id|name)="([^"]+)"/g), m => m[1]));
  for (const [, title] of body.matchAll(/^#{1,6} (.+)$/gm)) {
    const slug = title.trim().toLowerCase().replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/[^\p{L}\p{N}_ -]/gu, '').replaceAll(' ', '-');
    ids.add(slug);
  }
  return ids;
}

describe('public documentation', () => {
  it('resolves local links, section targets and image paths in current guides', () => {
    const guides = readdirSync(join(root, 'docs')).filter(name => /^[A-Za-z].*\.md$/.test(name));
    const files = [...readmes, ...guides.map(name => 'docs/' + name)];
    const invalid: string[] = [];
    const cache = new Map<string, Set<string>>();
    for (const file of files) {
      for (const match of prose(file).matchAll(/\]\(([^ )\n]+)\)|\b(?:href|src|srcset)="([^"]+)"/g)) {
        const url = match[1] || match[2];
        if (/^(?:\w+:|\/)/.test(url)) continue;
        const [path, id] = decodeURIComponent(url).split('#');
        const dest = resolve(root, path ? join(dirname(file), path) : file);
        if (!existsSync(dest)) invalid.push(file + ' → ' + url);
        else if (id && dest.endsWith('.md')) {
          if (!cache.has(dest)) cache.set(dest, headings(dest));
          if (!cache.get(dest)!.has(id)) invalid.push(file + ' → ' + url);
        }
      }
    }
    expect(invalid).toEqual([]);
  });

  it('keeps section artwork, host logos and setup commands aligned with the registry', () => {
    const targets = getSetupAgentTargets();
    const setup = read('docs/SETUP.md');
    const commands = Array.from(setup.matchAll(/^memorix setup --agent ([\w-]+) --global\s+#/gm), m => m[1]);
    expect(commands.sort()).toEqual([...targets].sort());
    const names = getAgentIntegrationEntries().filter(item => targets.includes(item.agent))
      .map(item => ({ codex: 'Codex CLI', copilot: 'Copilot CLI' } as Record<string, string>)[item.agent] ?? item.name);
    const sections = readmes.map(file => {
      const body = read(file);
      const cells = body.match(/<td\b[^>]*>[\s\S]*?<\/td>/g) ?? [];
      for (const name of names) {
        const cell = cells.find(value => value.includes('<strong>' + name + '</strong>'));
        expect(cell, file + ' ' + name).toContain('<img ');
      }
      expect(body).not.toMatch(/(?:\]\(|href=")(?:\.\/)?(?:clients\/|docs\/COMPONENTS\.md)/);
      return Array.from(body.matchAll(/src="assets\/tags\/(section-[\w-]+\.svg)"/g), m => m[1]);
    });
    expect(sections[0].length).toBeGreaterThan(0);
    expect(sections[0]).toEqual(sections[1]);
    expect(setup).toContain(countToolsInProfile('micro') + ' high-signal tools');
    expect(setup).toContain(countToolsInProfile('lite') + '-tool solo');
  });

  it('embeds the original PNG and plots the published measurement labels in both themes', () => {
    const logo = readFileSync(join(root, 'assets/logo.png')).toString('base64');
    const report = JSON.parse(read('docs/benchmarks/2.4.0.json'));
    const { hookIpc, retrieval, autopilotCompression, biTemporal } = report;
    const values = [
      hookIpc.cliHookColdStart.p50Ms, hookIpc.cliHookWithIpc.p50Ms,
      ...[retrieval.specificLookup, retrieval.broadQuery].flatMap(row => [row.p50Ms, row.p95Ms, row.p99Ms]),
      autopilotCompression.rawDumpApproxTokens.toLocaleString('en-US'), autopilotCompression.worksetApproxTokens,
      biTemporal.evolvedDecisionPairs,
    ];
    for (const suffix of ['', '-dark', '-zh', '-zh-dark']) {
      const hero = read('assets/readme-hero' + suffix + '.svg');
      expect(hero.includes('data:image/png;base64,' + logo + '"'), suffix + ' logo').toBe(true);
      const plot = read('assets/readme-benchmarks' + suffix + '.svg');
      const labels = new Set(Array.from(plot.matchAll(/<!-- (.*?) -->/g), m => m[1]));
      for (const value of values) expect(labels, suffix).toContain(String(value));
    }
  });
});
