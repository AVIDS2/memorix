import { lstat, open, realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { isCodeGraphExcludedPath } from '../codegraph/exclude.js';
import type { EvidenceCardStore } from '../store/evidence-store.js';
import { observationHash, sourceDigest, sourcePolicyKind, workspaceKey, type SourceFingerprint, type SourcePin } from '../store/source-policy.js';
import type { Observation } from '../types.js';

const maxBytes = 1024 * 1024;
const maxFiles = 8;
const dependency = /^(?:package(?:-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|requirements\.txt|pyproject\.toml|Cargo\.(?:toml|lock)|go\.(?:mod|sum))$/i;
const source = /\.(?:[cm]?[jt]sx?|py|rs|go|java|cs|c|cpp|h|hpp|rb|php|swift|kt|scala|vue|svelte|css|html|sql|md)$/i;
type Problem = 'missing' | 'unsupported' | 'oversized' | 'unavailable';
type Reason = Problem | 'unbound' | 'match' | 'dependency' | 'comments-or-format' | 'signature' | 'possible-move' | 'content';

async function inspect(root: string, file: string): Promise<SourceFingerprint | Problem> {
  const parts = file.split('/');
  if (file.length > 512 || parts.length > 32 || isCodeGraphExcludedPath(file.toLowerCase())
    || parts.some(p => !p || p.startsWith('.') || /[:\x00-\x1f]|[. ]$/.test(p) || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(p))
    || (!source.test(file) && !dependency.test(basename(file)))) return 'unsupported';
  try {
    let target = root;
    for (let i = 0; i < parts.length; i++) {
      target = join(target, parts[i]);
      const stat = await lstat(target);
      if (stat.isSymbolicLink() || !(i === parts.length - 1 ? stat.isFile() : stat.isDirectory())) return 'unsupported';
    }
    const handle = await open(target, 'r');
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || await realpath(target) !== target) return 'unsupported';
      if (stat.size > maxBytes) return 'oversized';
      const bytes = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) return 'unavailable';
        offset += bytesRead;
      }
      const after = await handle.stat();
      if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) return 'unavailable';
      const result: SourceFingerprint = { digest: sourceDigest(bytes) };
      // A printer match explains low-impact edits. It never authorizes reuse.
      if (/\.[cm]?[jt]sx?$/i.test(file)) {
        const { default: ts } = await import('typescript');
        const ast = ts.createSourceFile(file, bytes.toString('utf8'), ts.ScriptTarget.Latest);
        const printer = ts.createPrinter({ removeComments: true });
        // Short hashes only label differences. Eligibility uses the full byte digest.
        result.printed = sourceDigest(printer.printFile(ast)).slice(0, 24);
        const declarations = ast.statements.filter(ts.isFunctionDeclaration);
        const fn = declarations[0];
        if (declarations.length === 1 && fn?.name && fn.body) {
          result.symbol = sourceDigest(fn.name.text).slice(0, 24);
          const header = ts.factory.updateFunctionDeclaration(fn, fn.modifiers, fn.asteriskToken, fn.name,
            fn.typeParameters, fn.parameters, fn.type, undefined);
          result.signature = sourceDigest(printer.printNode(ts.EmitHint.Unspecified, header, ast)).slice(0, 24);
        }
      }
      return result;
    } finally {
      await handle.close();
    }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unavailable';
  }
}

export async function reviewSource(
  store: EvidenceCardStore, observation: Observation, root: string,
  action: 'check' | 'pin' | 'unpin', expected?: string,
) {
  const project = observation.projectId;
  const card = store.get(project, 'observation', String(observation.id));
  if (!card || card.capturedHash !== observationHash(observation)) throw new Error('Evidence card needs sync before review.');
  const workspace = workspaceKey(root);
  const files: { path: string; reason: Reason }[] = [];
  if (action === 'unpin') {
    store.recordEvent(project, card.id, sourcePolicyKind, JSON.stringify({ action, workspace }));
    return { status: 'unpinned', files };
  }
  const current = store.sourcePin(project, card.id);
  const paths = (observation.filesModified ?? []).map(file => file.replace(/\\/g, '/').replace(/^\.\//, ''));
  const fingerprints: SourceFingerprint[] = [];
  const baseline = current?.pin.observation === card.capturedHash ? current.pin.files : undefined;
  const valid = paths.length > 0 && paths.length <= maxFiles;
  const base = await realpath(root);
  for (const [i, file] of paths.slice(0, maxFiles).entries()) {
    const found = valid ? await inspect(base, file) : 'unsupported';
    const before = baseline?.[i];
    const reason = typeof found === 'string' ? found
      : !before ? 'unbound'
      : found.digest === before.digest ? 'match'
      : dependency.test(basename(file)) ? 'dependency'
      : found.printed && found.printed === before.printed ? 'comments-or-format'
      : found.symbol && before.symbol === found.symbol && before.signature !== found.signature ? 'signature' : 'content';
    if (typeof found !== 'string') fingerprints.push(found);
    files.push({ path: file, reason });
  }
  if (baseline && fingerprints.length === paths.length) {
    for (const [i, before] of baseline.entries()) {
      if (!before.symbol || files[i]?.reason !== 'content' || before.symbol === fingerprints[i]?.symbol) continue;
      const candidates = fingerprints.filter(f => f.symbol === before.symbol);
      if (baseline.filter(f => f.symbol === before.symbol).length === 1
        && candidates.length === 1 && candidates[0].signature === before.signature) {
        files[i].reason = 'possible-move';
      }
    }
  }
  const snapshot = valid && fingerprints.length === paths.length
    ? sourceDigest(JSON.stringify([card.capturedHash, fingerprints.map(f => f.digest)])) : undefined;
  if (action === 'pin') {
    if (!snapshot || expected !== snapshot) throw new Error('Run evidence check and pass the current complete --snapshot before pinning.');
    const pin: SourcePin = { action, workspace, observation: card.capturedHash, snapshot, files: fingerprints };
    const detail = JSON.stringify(pin);
    if (detail.length > 2000) throw new Error('Source pin exceeds event size.');
    store.recordEvent(project, card.id, sourcePolicyKind, detail);
    return { status: 'pinned', snapshot, files };
  }
  const status = files.some(f => f.reason === 'missing') ? 'missing'
    : !snapshot ? 'unavailable' : !current ? 'unpinned'
    : snapshot === current.pin.snapshot ? 'match' : 'changed';
  if (current) {
    store.recordEvent(project, card.id, 'source-check:' + workspace, JSON.stringify({
      pin: current.id, snapshot, status, reasons: files.map(f => f.reason),
    }));
  }
  return { status, snapshot, files, ...(valid ? {} : { reason: 'Review requires 1 to 8 linked files.' }) };
}
