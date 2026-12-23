import { refreshPinnedSources } from '../memory/source-review.js';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, type Dirent } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import type { CodeEdge, CodeFile, CodeStateSnapshot, CodeSymbol } from './types.js';
import { collectCodeStateSnapshot } from './code-state.js';
import { makeCodeEdgeId, makeCodeFileId, makeCodeSymbolId, normalizeCodePath } from './ids.js';
import { isCodeGraphExcludedPath, normalizeCodeGraphExcludePatterns } from './exclude.js';
import { CodeGraphStore, type CodeGraphFileDelta } from './store.js';
import { buildTypeScriptSemanticIndex, isSemanticLanguage } from './semantic-provider.js';

export interface LiteIndexOptions {
  projectId: string;
  projectRoot: string;
  exclude?: string[];
  maxFiles?: number;
  maxFileBytes?: number;
  /** Lease check for background scans. Never called after graph publication begins. */
  checkpoint?: () => void;
  /** Injectable only for deterministic failure-path tests. */
  semanticIndexer?: typeof buildTypeScriptSemanticIndex;
}

export interface LiteIndexResult {
  files: CodeFile[];
  symbols: CodeSymbol[];
  edges: CodeEdge[];
  skippedOversizedFiles: number;
  unreadableFiles: number;
}

export interface LiteRefreshResult {
  sourceReview: Awaited<ReturnType<typeof refreshPinnedSources>>;
  scannedFiles: number;
  changedFiles: number;
  unchangedFiles: number;
  metadataOnlyFiles: number;
  removedFiles: number;
  indexedSymbols: number;
  indexedEdges: number;
  skippedOversizedFiles: number;
  unreadableFiles: number;
  removalScanDeferred: boolean;
  snapshot: CodeStateSnapshot;
  semantic?: {
    state: 'ready' | 'partial' | 'failed';
    parsedFiles: number;
    affectedFiles: number;
    symbols: number;
    edges: number;
    parserErrors: number;
    unresolvedCalls: number;
    durationMs: number;
    error?: string;
  };
}

export const DEFAULT_CODEGRAPH_MAX_FILE_BYTES = 2 * 1024 * 1024;

const LANGUAGE_BY_EXTENSION = new Map<string, string>([
  ['.ts', 'typescript'],
  ['.tsx', 'typescript'],
  ['.js', 'javascript'],
  ['.jsx', 'javascript'],
  ['.mjs', 'javascript'],
  ['.cjs', 'javascript'],
  ['.py', 'python'],
  ['.go', 'go'],
  ['.rs', 'rust'],
  ['.java', 'java'],
  ['.cs', 'csharp'],
  ['.c', 'c'],
  ['.h', 'c'],
  ['.cpp', 'cpp'],
  ['.cc', 'cpp'],
  ['.cxx', 'cpp'],
  ['.hpp', 'cpp'],
  ['.hh', 'cpp'],
  ['.hxx', 'cpp'],
  ['.php', 'php'],
  ['.rb', 'ruby'],
  ['.kt', 'kotlin'],
  ['.kts', 'kotlin'],
]);

const SUPPORTED_EXTENSIONS = new Set(LANGUAGE_BY_EXTENSION.keys());

interface SymbolPattern {
  kind: CodeSymbol['kind'];
  re: RegExp;
}

interface LanguageProfile {
  symbols: SymbolPattern[];
  imports: RegExp[];
}

const identifier = String.raw`([A-Za-z_$][\w$]*)`;
const languageProfiles: Record<string, LanguageProfile> = {
  typescript: {
    symbols: [
      { kind: 'function', re: new RegExp(String.raw`(?:export\s+)?(?:async\s+)?function\s+${identifier}\s*\([^)]*\)`, 'g') },
      { kind: 'class', re: new RegExp(String.raw`(?:export\s+)?class\s+${identifier}\b`, 'g') },
      { kind: 'interface', re: new RegExp(String.raw`(?:export\s+)?interface\s+${identifier}\b`, 'g') },
      { kind: 'type', re: new RegExp(String.raw`(?:export\s+)?type\s+${identifier}\b`, 'g') },
      { kind: 'constant', re: new RegExp(String.raw`(?:export\s+)?const\s+${identifier}\s*=`, 'g') },
    ],
    imports: [/import\s+(?:[^'"]+\s+from\s+)?['"]([^'"]+)['"]/g],
  },
  javascript: {
    symbols: [
      { kind: 'function', re: new RegExp(String.raw`(?:export\s+)?(?:async\s+)?function\s+${identifier}\s*\([^)]*\)`, 'g') },
      { kind: 'class', re: new RegExp(String.raw`(?:export\s+)?class\s+${identifier}\b`, 'g') },
      { kind: 'constant', re: new RegExp(String.raw`(?:export\s+)?const\s+${identifier}\s*=`, 'g') },
    ],
    imports: [/import\s+(?:[^'"]+\s+from\s+)?['"]([^'"]+)['"]/g, /require\(['"]([^'"]+)['"]\)/g],
  },
  python: {
    symbols: [
      { kind: 'class', re: /^class\s+([A-Za-z_][\w]*)\b/gm },
      { kind: 'function', re: /^def\s+([A-Za-z_][\w]*)\s*\(/gm },
      { kind: 'function', re: /^async\s+def\s+([A-Za-z_][\w]*)\s*\(/gm },
    ],
    imports: [/^import\s+([A-Za-z_][\w.]*)(?:\s+as\s+\w+)?/gm, /^from\s+([A-Za-z_][\w.]*)\s+import\s+/gm],
  },
  go: {
    symbols: [
      { kind: 'function', re: /^func\s+(?:\([^)]+\)\s*)?([A-Za-z_][\w]*)\s*\(/gm },
      { kind: 'type', re: /^type\s+([A-Za-z_][\w]*)\s+(?:struct|interface)\b/gm },
    ],
    imports: [/import\s+"([^"]+)"/g, /import\s*\(([\s\S]*?)\)/g],
  },
  rust: {
    symbols: [
      { kind: 'function', re: /(?:pub\s+)?fn\s+([A-Za-z_][\w]*)\s*\(/g },
      { kind: 'class', re: /(?:pub\s+)?struct\s+([A-Za-z_][\w]*)\b/g },
      { kind: 'type', re: /(?:pub\s+)?enum\s+([A-Za-z_][\w]*)\b/g },
      { kind: 'interface', re: /(?:pub\s+)?trait\s+([A-Za-z_][\w]*)\b/g },
    ],
    imports: [/use\s+([^;]+);/g],
  },
  java: {
    symbols: [
      { kind: 'class', re: /\b(?:public|private|protected)?\s*(?:abstract\s+|final\s+)?class\s+([A-Za-z_][\w]*)\b/g },
      { kind: 'interface', re: /\b(?:public|private|protected)?\s*interface\s+([A-Za-z_][\w]*)\b/g },
      { kind: 'method', re: /\b(?:public|private|protected)\s+(?:static\s+)?(?:final\s+)?[A-Za-z_<>\[\], ?]+\s+([A-Za-z_][\w]*)\s*\([^)]*\)\s*\{/g },
    ],
    imports: [/import\s+([^;]+);/g],
  },
  csharp: {
    symbols: [
      { kind: 'class', re: /\b(?:public|private|protected|internal)?\s*(?:abstract\s+|sealed\s+|static\s+)?class\s+([A-Za-z_][\w]*)\b/g },
      { kind: 'interface', re: /\b(?:public|private|protected|internal)?\s*interface\s+([A-Za-z_][\w]*)\b/g },
      { kind: 'method', re: /\b(?:public|private|protected|internal)\s+(?:static\s+)?[A-Za-z_<>\[\], ?]+\s+([A-Za-z_][\w]*)\s*\([^)]*\)\s*\{/g },
    ],
    imports: [/using\s+([^;]+);/g],
  },
  c: {
    symbols: [
      { kind: 'type', re: /\bstruct\s+([A-Za-z_][\w]*)\b/g },
      { kind: 'function', re: /^(?:[A-Za-z_][\w]*\s+)+([A-Za-z_][\w]*)\s*\([^;{}]*\)\s*\{/gm },
    ],
    imports: [/#include\s+[<"]([^>"]+)[>"]/g],
  },
  cpp: {
    symbols: [
      { kind: 'class', re: /\bclass\s+([A-Za-z_][\w]*)\b/g },
      { kind: 'type', re: /\bstruct\s+([A-Za-z_][\w]*)\b/g },
      { kind: 'function', re: /^(?:[A-Za-z_:][\w:<>,~*&\s]*\s+)+([A-Za-z_][\w]*)\s*\([^;{}]*\)\s*\{/gm },
    ],
    imports: [/#include\s+[<"]([^>"]+)[>"]/g],
  },
  php: {
    symbols: [
      { kind: 'class', re: /\bclass\s+([A-Za-z_][\w]*)\b/g },
      { kind: 'interface', re: /\binterface\s+([A-Za-z_][\w]*)\b/g },
      { kind: 'function', re: /\bfunction\s+([A-Za-z_][\w]*)\s*\(/g },
    ],
    imports: [/(?:require|include)(?:_once)?\s*\(?\s*['"]([^'"]+)['"]/g],
  },
  ruby: {
    symbols: [
      { kind: 'class', re: /^class\s+([A-Za-z_][\w]*(?:::[A-Za-z_][\w]*)*)/gm },
      { kind: 'function', re: /^def\s+([A-Za-z_][\w]*[!?=]?)/gm },
    ],
    imports: [/require\s+['"]([^'"]+)['"]/g],
  },
  kotlin: {
    symbols: [
      { kind: 'class', re: /\bclass\s+([A-Za-z_][\w]*)\b/g },
      { kind: 'interface', re: /\binterface\s+([A-Za-z_][\w]*)\b/g },
      { kind: 'function', re: /\bfun\s+([A-Za-z_][\w]*)\s*\(/g },
    ],
    imports: [/import\s+([A-Za-z_][\w.]+)/g],
  },
};

function hashText(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function extension(path: string): string {
  const index = path.lastIndexOf('.');
  return index === -1 ? '' : path.slice(index);
}

function languageForPath(path: string): string {
  const ext = extension(path);
  return LANGUAGE_BY_EXTENSION.get(ext) ?? 'unknown';
}

function resolveMaxFileBytes(value: number | undefined): number {
  if (!Number.isFinite(value)) return DEFAULT_CODEGRAPH_MAX_FILE_BYTES;
  return Math.max(1, Math.floor(value!));
}

function isPythonVirtualenvDir(dir: string): boolean {
  // PEP 405 virtualenvs place a `pyvenv.cfg` at their root regardless of the
  // directory name (`.venv`, `.venv-leann`, `env`, uv/poetry envs, ...). Their
  // `site-packages` trees are large and generated; descending into one can stall
  // `codegraph refresh`, so skip virtualenvs by this marker rather than by name.
  return existsSync(join(dir, 'pyvenv.cfg'));
}

interface WalkResult {
  paths: string[];
  unreadableDirs: string[];
}

function rootScanError(root: string, error: unknown): Error {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  const detail = error instanceof Error ? error.message : String(error);
  if (code === 'ENOENT') return new Error(`CodeGraph scan root does not exist: ${root}`);
  if (code === 'ENOTDIR') return new Error(`CodeGraph scan root is not a directory: ${root}`);
  return new Error(`CodeGraph scan root is not readable: ${root} (${detail})`);
}

function isDeletedDirectory(dir: string, error: unknown): boolean {
  const errno = error as NodeJS.ErrnoException | null;
  if (errno?.code !== 'ENOENT' && errno?.code !== 'ENOTDIR') return false;
  if (typeof errno.path === 'string' && resolve(errno.path) === resolve(dir)) return true;
  try {
    statSync(dir);
    return false;
  } catch (statError) {
    const code = (statError as NodeJS.ErrnoException | null)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

function walk(root: string, exclude: string[], maxFiles: number): WalkResult {
  const out: string[] = [];
  const unreadableDirs: string[] = [];
  const visit = (dir: string, isRoot: boolean) => {
    if (!isRoot && out.length >= maxFiles) return;
    let entries: Dirent<string>[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (isRoot) throw rootScanError(root, error);
      if (isDeletedDirectory(dir, error)) return;
      unreadableDirs.push(normalizeCodePath(relative(root, dir)));
      return;
    }
    // Even at maxFiles === 0 the root itself must be proven enumerable.
    if (out.length >= maxFiles) return;

    for (const entry of entries) {
      const abs = join(dir, entry.name);
      const rel = normalizeCodePath(relative(root, abs));
      if (isCodeGraphExcludedPath(rel, exclude)) continue;
      if (entry.isDirectory()) {
        if (entry.name === '.git' || entry.name === '.worktrees' || entry.name === '.tmp' || entry.name === 'node_modules') continue;
        if (rel === '.claude/worktrees' || rel.startsWith('.claude/worktrees/')) continue;
        if (isPythonVirtualenvDir(abs)) continue;
        visit(abs, false);
        if (out.length >= maxFiles) return;
        continue;
      }
      if (!entry.isFile()) continue;
      if (!SUPPORTED_EXTENSIONS.has(extension(entry.name))) continue;
      out.push(abs);
      if (out.length >= maxFiles) return;
    }
  };
  visit(root, true);
  return { paths: out, unreadableDirs };
}

function isPathUnderDirectory(filePath: string, directory: string): boolean {
  const path = normalizeCodePath(filePath);
  const dir = normalizeCodePath(directory).replace(/\/+$/, '');
  return dir.length > 0 && (path === dir || path.startsWith(`${dir}/`));
}

function lineOf(text: string, index: number): number {
  return text.slice(0, index).split(/\r?\n/).length;
}

function extractSymbols(projectId: string, file: CodeFile, text: string, indexedAt: string): CodeSymbol[] {
  const symbols: CodeSymbol[] = [];
  const profile = file.language ? languageProfiles[file.language] : undefined;
  const patterns = profile?.symbols ?? [];

  for (const { kind, re } of patterns) {
    re.lastIndex = 0;
    for (const match of text.matchAll(re)) {
      const name = match[1];
      if (!name || name.includes('\n')) continue;
      const startLine = lineOf(text, match.index ?? 0);
      const id = makeCodeSymbolId({ projectId, path: file.path, qualifiedName: name, kind });
      symbols.push({
        id,
        projectId,
        fileId: file.id,
        path: file.path,
        name,
        qualifiedName: name,
        kind,
        startLine,
        endLine: startLine,
        signature: match[0].slice(0, 160),
        contentHash: hashText(match[0]),
        indexedAt,
        source: 'lite-regex',
      });
    }
  }
  return symbols;
}

function extractImportEdges(projectId: string, file: CodeFile, text: string, indexedAt: string): CodeEdge[] {
  const edges: CodeEdge[] = [];
  const profile = file.language ? languageProfiles[file.language] : undefined;
  const imports = profile?.imports ?? [];

  for (const re of imports) {
    re.lastIndex = 0;
    for (const match of text.matchAll(re)) {
      const target = (match[1] ?? '').trim();
      if (!target) continue;
      if (target.includes('\n')) {
        for (const line of target.split(/\r?\n/).map(item => item.trim().replace(/^"|"$/g, '')).filter(Boolean)) {
          const id = makeCodeEdgeId(projectId, file.id, 'imports', line);
          edges.push({
            id,
            projectId,
            fromFileId: file.id,
            type: 'imports',
            confidence: 0.7,
            evidence: line,
            indexedAt,
            source: 'lite-regex',
          });
        }
        continue;
      }
    const id = makeCodeEdgeId(projectId, file.id, 'imports', target);
    edges.push({
      id,
      projectId,
      fromFileId: file.id,
      type: 'imports',
      confidence: 0.7,
      evidence: target,
      indexedAt,
      source: 'lite-regex',
    });
    }
  }
  return edges;
}

interface LiteFileIndexAttempt {
  delta?: CodeGraphFileDelta;
  unreadable: boolean;
}

function indexFileLite(
  projectId: string,
  projectRoot: string,
  abs: string,
  indexedAt: string,
  fileStat?: ReturnType<typeof statSync>,
): LiteFileIndexAttempt {
  const rel = normalizeCodePath(relative(projectRoot, abs));
  try {
    const text = readFileSync(abs, 'utf-8');
    const stat = fileStat ?? statSync(abs);
    const file: CodeFile = {
      id: makeCodeFileId(projectId, rel),
      projectId,
      path: rel,
      language: languageForPath(rel),
      contentHash: hashText(text),
      // Preserve filesystem precision. Rounding here made same-size edits in
      // a short Windows timestamp window indistinguishable to refresh.
      mtimeMs: Number(stat.mtimeMs),
      sizeBytes: Number(stat.size),
      indexedAt,
      source: 'lite-regex',
    };
    return {
      delta: {
        file,
        symbols: extractSymbols(projectId, file, text, indexedAt),
        edges: extractImportEdges(projectId, file, text, indexedAt),
      },
      unreadable: false,
    };
  } catch {
    return { unreadable: true };
  }
}

export async function indexProjectLite(options: LiteIndexOptions): Promise<LiteIndexResult> {
  const exclude = normalizeCodeGraphExcludePatterns(options.exclude);
  const maxFiles = options.maxFiles ?? 5000;
  const maxFileBytes = resolveMaxFileBytes(options.maxFileBytes);
  const indexedAt = new Date().toISOString();
  const { paths, unreadableDirs } = walk(options.projectRoot, exclude, maxFiles);
  const files: CodeFile[] = [];
  const symbols: CodeSymbol[] = [];
  const edges: CodeEdge[] = [];
  let skippedOversizedFiles = 0;
  let unreadableFiles = unreadableDirs.length;

  for (const abs of paths) {
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(abs);
    } catch {
      unreadableFiles++;
      continue;
    }
    if (Number(stat.size) > maxFileBytes) {
      skippedOversizedFiles++;
      continue;
    }
    const attempt = indexFileLite(options.projectId, options.projectRoot, abs, indexedAt, stat);
    if (!attempt.delta) {
      if (attempt.unreadable) unreadableFiles++;
      continue;
    }
    files.push(attempt.delta.file);
    symbols.push(...attempt.delta.symbols);
    edges.push(...attempt.delta.edges);
  }

  return { files, symbols, edges, skippedOversizedFiles, unreadableFiles };
}

/**
 * Refresh the Lite graph incrementally. A directory walk is still necessary to
 * discover deletes, but unchanged files are not read, hashed, or reparsed.
 */
export async function refreshProjectLite(
  store: CodeGraphStore,
  options: LiteIndexOptions,
): Promise<LiteRefreshResult> {
  const exclude = normalizeCodeGraphExcludePatterns(options.exclude);
  const maxFiles = options.maxFiles ?? 5000;
  const maxFileBytes = resolveMaxFileBytes(options.maxFileBytes);
  const indexedAt = new Date().toISOString();
  options.checkpoint?.();
  const { paths, unreadableDirs } = walk(options.projectRoot, exclude, maxFiles);
  const startingSnapshot = store.latestSnapshot(options.projectId)?.id;
  const existingByPath = new Map(store.listFiles(options.projectId).map((file) => [file.path, file]));
  const changedPaths = new Set<string>();
  const changed: CodeGraphFileDelta[] = [];
  const metadataOnly: CodeFile[] = [];
  const seenPaths = new Set<string>();
  const oversizedExistingFileIds = new Set<string>();
  const unreadablePaths = new Set<string>();
  const pathsWithUnchangedMetadata = new Set<string>();
  let unchangedFiles = 0;
  let skippedOversizedFiles = 0;
  let unreadableFiles = unreadableDirs.length;
  const isUnreadablePath = (filePath: string) =>
    unreadablePaths.has(filePath) || unreadableDirs.some(dir => isPathUnderDirectory(filePath, dir));

  let scanned = 0;
  for (const abs of paths) {
    if (scanned++ % 32 === 0) options.checkpoint?.();
    const rel = normalizeCodePath(relative(options.projectRoot, abs));
    // A discovered but temporarily unreadable path is not deletion evidence.
    seenPaths.add(rel);
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(abs);
    } catch {
      unreadableFiles++;
      unreadablePaths.add(rel);
      continue;
    }
    const existing = existingByPath.get(rel);
    const mtimeMs = Number(stat.mtimeMs);
    const sizeBytes = Number(stat.size);
    if (sizeBytes > maxFileBytes) {
      skippedOversizedFiles++;
      if (existing) oversizedExistingFileIds.add(existing.id);
      changedPaths.add(rel);
      continue;
    }
    if (existing && existing.mtimeMs === mtimeMs && existing.sizeBytes === sizeBytes) {
      pathsWithUnchangedMetadata.add(rel);
      unchangedFiles++;
      continue;
    }

    const attempt = indexFileLite(options.projectId, options.projectRoot, abs, indexedAt, stat);
    if (!attempt.delta) {
      if (attempt.unreadable) {
        unreadableFiles++;
        unreadablePaths.add(rel);
      }
      continue;
    }
    const delta = attempt.delta;
    if (existing?.contentHash === delta.file.contentHash) {
      metadataOnly.push(delta.file);
      unchangedFiles++;
      // A previous scan deferred semantic work while this file was unreadable.
      if (existing.mtimeMs === undefined) changedPaths.add(rel);
    } else {
      changed.push(delta);
      changedPaths.add(rel);
    }
  }

  // At the file cap, absence from this partial walk is not proof of deletion.
  const removalScanDeferred = paths.length >= maxFiles;
  const removedFileIds = [...new Set([
    ...oversizedExistingFileIds,
    ...(removalScanDeferred
      ? []
      : [...existingByPath.values()]
        .filter((file) => !seenPaths.has(file.path))
        .filter((file) => !isUnreadablePath(file.path))
        .map((file) => file.id)),
  ])];
  const removed = new Set(removedFileIds);
  for (const file of existingByPath.values()) {
    if (removed.has(file.id)) changedPaths.add(file.path);
  }
  // An export or symbol change can invalidate the semantic edges of every
  // local importer. Capture those paths before applyFileDeltas clears them.
  const affectedSemanticPaths = new Set([
    ...changedPaths,
    ...store.listImportDependentPaths(
      options.projectId,
      [...changedPaths],
      changed.map(delta => delta.file.path),
    ),
  ]);
  // Compile against the proposed file set. Publishing the regex deltas first
  // would discard the previous semantic graph even if the worker then pauses.
  const replaced = new Set([...removed, ...changed.map(delta => delta.file.id)]);
  const next = new Map([...existingByPath].filter(([, file]) => !removed.has(file.id)));
  for (const delta of changed) next.set(delta.file.path, delta.file);
  for (const file of metadataOnly) next.set(file.path, file);
  // Match SQLite's binary path order without encoding strings on every comparison.
  const currentFiles = [...next.values()].map(file => ({ file, key: Buffer.from(file.path) }))
    .sort((a, b) => Buffer.compare(a.key, b.key)).map(entry => entry.file);
  const full = !store.hasRetainedSemanticSymbols(options.projectId, replaced);
  const semanticPaths: string[] = [];
  for (const file of currentFiles) {
    if (!isSemanticLanguage(file.language) || (!full && !affectedSemanticPaths.has(file.path))) continue;
    if (isUnreadablePath(file.path)) continue;
    if (pathsWithUnchangedMetadata.has(file.path)) {
      // A dependency change can select a file that the Lite pass did not read.
      try {
        readFileSync(join(options.projectRoot, file.path));
      } catch {
        unreadablePaths.add(file.path);
        unreadableFiles++;
        unchangedFiles--;
        continue;
      }
    }
    semanticPaths.push(file.path);
  }
  const unreadableFilesInStore = currentFiles.filter(file => isUnreadablePath(file.path));
  const unreadableExistingFileIds = unreadableFilesInStore.map(file => file.id);
  for (const file of unreadableFilesInStore) {
    if (isSemanticLanguage(file.language) && file.mtimeMs !== undefined) {
      metadataOnly.push({ ...file, mtimeMs: undefined });
    }
  }
  let semantic: ReturnType<typeof buildTypeScriptSemanticIndex> | undefined;
  let compilationError: unknown;
  if (semanticPaths.length) {
    options.checkpoint?.();
    // A failed lease read must abort the scan, even if the compiler handles
    // the exception internally or the next lease read would succeed.
    let probeFailure: { error: unknown } | undefined;
    const checkpoint = options.checkpoint && (() => {
      try { options.checkpoint!(); }
      catch (error) { probeFailure = { error }; throw error; }
    });
    try {
      semantic = (options.semanticIndexer ?? buildTypeScriptSemanticIndex)({
        projectId: options.projectId, projectRoot: options.projectRoot,
        files: currentFiles.filter(file => !isUnreadablePath(file.path)),
        exclude, includePaths: semanticPaths, checkpoint,
      });
    } catch (error) {
      compilationError = error;
    }
    if (probeFailure) throw probeFailure.error;
  }

  const completeness = {
    scannedFiles: paths.length,
    maxFiles,
    changedFiles: changed.length,
    unchangedFiles,
    metadataOnlyFiles: metadataOnly.length,
    removedFiles: removedFileIds.length,
    skippedOversizedFiles,
    unreadableFiles,
    removalScanDeferred,
  };
  const snapshotInput = await collectCodeStateSnapshot({
    projectId: options.projectId,
    projectRoot: options.projectRoot,
    provider: 'lite',
    indexedAt,
    completeness,
  });

  // Last safe pause point. Finish graph, snapshot and source checks as a unit
  // from here on, even if the owner receives EOF during a write.
  options.checkpoint?.();
  try {
    readdirSync(options.projectRoot, { withFileTypes: true });
  } catch (error) {
    throw rootScanError(options.projectRoot, error);
  }
  if (store.latestSnapshot(options.projectId)?.id !== startingSnapshot) {
    throw new Error('CodeGraph snapshot changed during scan. Retry the refresh against the newer snapshot.');
  }
  store.applyFileDeltas(options.projectId, {
    changed, metadataOnly, removedFileIds, preserveEdgesFromFileIds: unreadableExistingFileIds,
  });
  let semanticSummary: LiteRefreshResult['semantic'];
  if (semanticPaths.length > 0) {
    try {
      if (!semantic) throw compilationError;
      store.replaceSemanticSlice(options.projectId, semanticPaths, semantic, unreadableExistingFileIds);
      semanticSummary = {
        state: semantic.parserErrors > 0 ? 'partial' : 'ready',
        parsedFiles: semantic.parsedFiles,
        affectedFiles: semanticPaths.length,
        symbols: semantic.symbols.length,
        edges: semantic.edges.length,
        parserErrors: semantic.parserErrors,
        unresolvedCalls: semantic.unresolvedCalls,
        durationMs: semantic.durationMs,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      store.markSemanticSliceFailed(options.projectId, semanticPaths, message, unreadableExistingFileIds);
      semanticSummary = {
        state: 'failed',
        parsedFiles: 0,
        affectedFiles: semanticPaths.length,
        symbols: 0,
        edges: 0,
        parserErrors: semanticPaths.length,
        unresolvedCalls: 0,
        durationMs: 0,
        error: message.slice(0, 500),
      };
    }
  }
  const snapshot = store.recordCodeStateSnapshot(snapshotInput);
  const sourceReview = await refreshPinnedSources(store.getDataDir(), options.projectId, options.projectRoot,
    { exclude, maxFiles, maxFileBytes });
  return {
    sourceReview,
    scannedFiles: paths.length,
    changedFiles: changed.length,
    unchangedFiles,
    metadataOnlyFiles: metadataOnly.length,
    removedFiles: removedFileIds.length,
    indexedSymbols: changed.reduce((total, delta) => total + delta.symbols.length, 0),
    indexedEdges: changed.reduce((total, delta) => total + delta.edges.length, 0),
    skippedOversizedFiles,
    unreadableFiles,
    removalScanDeferred,
    snapshot,
    ...(semanticSummary ? { semantic: semanticSummary } : {}),
  };
}
