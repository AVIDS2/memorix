import { randomUUID } from 'node:crypto';
import { posix as pathPosix } from 'node:path';
import { getDatabase } from '../store/sqlite-db.js';
import { retrySqliteBusySync } from '../store/sqlite-reliability.js';
import type {
  CodeEdge,
  CodeFile,
  CodeGraphImpactSlice,
  CodeGraphStatus,
  CodeStateDiff,
  CodeStateFileChange,
  CodeStateSnapshotFile,
  CodeStateScanCompleteness,
  CodeStateSnapshot,
  CodeStateSnapshotInput,
  CodeSymbol,
  ObservationCodeRef,
} from './types.js';
import { normalizeCodePath } from './ids.js';

export interface CodeGraphFileDelta {
  file: CodeFile;
  symbols: CodeSymbol[];
  edges: CodeEdge[];
}

// Compiler edges can identify their source by symbol instead of file.
const EDGE_SOURCE_FILE = `COALESCE(fromFileId, (
  SELECT fileId FROM code_symbols WHERE projectId = code_edges.projectId AND id = fromSymbolId
), '')`;

function rowToFile(row: any): CodeFile {
  return {
    id: row.id,
    projectId: row.projectId,
    path: row.path,
    ...(row.language ? { language: row.language } : {}),
    contentHash: row.contentHash,
    ...(row.mtimeMs != null ? { mtimeMs: row.mtimeMs } : {}),
    ...(row.sizeBytes != null ? { sizeBytes: row.sizeBytes } : {}),
    indexedAt: row.indexedAt,
    ...(row.gitCommit ? { gitCommit: row.gitCommit } : {}),
    ...(row.source ? { source: row.source } : {}),
    ...(row.parserError ? { parserError: row.parserError } : {}),
    ...(row.snapshotId ? { snapshotId: row.snapshotId } : {}),
    ...(row.sourceEpoch != null ? { sourceEpoch: Number(row.sourceEpoch) } : {}),
  };
}

function rowToSymbol(row: any): CodeSymbol {
  return {
    id: row.id,
    projectId: row.projectId,
    fileId: row.fileId,
    path: row.path,
    name: row.name,
    qualifiedName: row.qualifiedName,
    kind: row.kind,
    ...(row.startLine != null ? { startLine: row.startLine } : {}),
    ...(row.endLine != null ? { endLine: row.endLine } : {}),
    ...(row.signature ? { signature: row.signature } : {}),
    ...(row.contentHash ? { contentHash: row.contentHash } : {}),
    indexedAt: row.indexedAt,
    stale: !!row.stale,
    ...(row.source ? { source: row.source } : {}),
    ...(row.snapshotId ? { snapshotId: row.snapshotId } : {}),
    ...(row.sourceEpoch != null ? { sourceEpoch: Number(row.sourceEpoch) } : {}),
  } as CodeSymbol;
}

function rowToEdge(row: any): CodeEdge {
  return {
    id: row.id,
    projectId: row.projectId,
    ...(row.fromSymbolId ? { fromSymbolId: row.fromSymbolId } : {}),
    ...(row.toSymbolId ? { toSymbolId: row.toSymbolId } : {}),
    ...(row.fromFileId ? { fromFileId: row.fromFileId } : {}),
    ...(row.toFileId ? { toFileId: row.toFileId } : {}),
    type: row.type,
    confidence: row.confidence,
    ...(row.evidence ? { evidence: row.evidence } : {}),
    ...(row.source ? { source: row.source } : {}),
    indexedAt: row.indexedAt,
    ...(row.snapshotId ? { snapshotId: row.snapshotId } : {}),
    ...(row.sourceEpoch != null ? { sourceEpoch: Number(row.sourceEpoch) } : {}),
  } as CodeEdge;
}

function resolveRelativeImportTarget(
  sourcePath: string,
  evidence: string | undefined,
  fileByPath: Map<string, CodeFile>,
): CodeFile | undefined {
  const target = evidence?.trim().replace(/\\/g, '/');
  if (!target?.startsWith('.')) return undefined;
  const base = normalizeCodePath(pathPosix.normalize(pathPosix.join(pathPosix.dirname(sourcePath), target)));
  if (!base || base === '..' || base.startsWith('../')) return undefined;
  const candidates = [base];
  const extensionMatch = base.match(/(\.[A-Za-z0-9]+)$/);
  const hasExtension = Boolean(extensionMatch);
  if (!hasExtension) {
    const extensions = [...new Set([...fileByPath.keys()]
      .map(path => path.match(/(\.[A-Za-z0-9]+)$/)?.[1])
      .filter((extension): extension is string => Boolean(extension)))];
    for (const extension of extensions) {
      candidates.push(`${base}${extension}`, `${base}/index${extension}`);
    }
  } else {
    // Node ESM projects commonly import the emitted .js path from a .ts source.
    // Keep an exact path first, then resolve only equivalent local source forms.
    const sourceStem = base.slice(0, -extensionMatch![1].length);
    const sourceExtensions = extensionMatch![1] === '.js'
      ? ['.ts', '.tsx', '.js', '.jsx']
      : extensionMatch![1] === '.mjs'
        ? ['.mts', '.mjs']
        : extensionMatch![1] === '.cjs'
          ? ['.cts', '.cjs']
          : [];
    for (const extension of sourceExtensions) candidates.push(`${sourceStem}${extension}`);
  }
  return candidates.map(candidate => fileByPath.get(candidate)).find((file): file is CodeFile => Boolean(file));
}

function rowToRef(row: any): ObservationCodeRef {
  return {
    id: row.id,
    projectId: row.projectId,
    observationId: row.observationId,
    ...(row.fileId ? { fileId: row.fileId } : {}),
    ...(row.symbolId ? { symbolId: row.symbolId } : {}),
    ...(row.capturedFileHash ? { capturedFileHash: row.capturedFileHash } : {}),
    ...(row.capturedSymbolHash ? { capturedSymbolHash: row.capturedSymbolHash } : {}),
    status: row.status,
    ...(row.reason ? { reason: row.reason } : {}),
    createdAt: row.createdAt,
    ...(row.updatedAt ? { updatedAt: row.updatedAt } : {}),
    ...(row.snapshotId ? { snapshotId: row.snapshotId } : {}),
  } as ObservationCodeRef;
}

function parseCompleteness(raw: unknown): CodeStateScanCompleteness {
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid completeness');
    return {
      scannedFiles: Number((parsed as any).scannedFiles) || 0,
      maxFiles: Number((parsed as any).maxFiles) || 0,
      changedFiles: Number((parsed as any).changedFiles) || 0,
      unchangedFiles: Number((parsed as any).unchangedFiles) || 0,
      metadataOnlyFiles: Number((parsed as any).metadataOnlyFiles) || 0,
      removedFiles: Number((parsed as any).removedFiles) || 0,
      skippedOversizedFiles: Number((parsed as any).skippedOversizedFiles) || 0,
      unreadableFiles: Number((parsed as any).unreadableFiles) || 0,
      removalScanDeferred: Boolean((parsed as any).removalScanDeferred),
    };
  } catch {
    return {
      scannedFiles: 0,
      maxFiles: 0,
      changedFiles: 0,
      unchangedFiles: 0,
      metadataOnlyFiles: 0,
      removedFiles: 0,
      skippedOversizedFiles: 0,
      unreadableFiles: 0,
      removalScanDeferred: false,
    };
  }
}

function rowToSnapshot(row: any): CodeStateSnapshot {
  return {
    id: row.id,
    projectId: row.projectId,
    provider: row.provider,
    ...(row.baseRevision ? { baseRevision: row.baseRevision } : {}),
    worktreeFingerprint: row.worktreeFingerprint,
    worktreeState: row.worktreeState,
    changedPathCount: Number(row.changedPathCount),
    indexedAt: row.indexedAt,
    sourceEpoch: Number(row.sourceEpoch),
    completeness: parseCompleteness(row.completenessJson),
    ...(row.previousSnapshotId ? { previousSnapshotId: row.previousSnapshotId } : {}),
  } as CodeStateSnapshot;
}

function rowToSnapshotFile(row: any): CodeStateSnapshotFile {
  return {
    snapshotId: row.snapshotId,
    projectId: row.projectId,
    fileId: row.fileId,
    path: row.path,
    contentHash: row.contentHash,
  };
}

function snapshotIsIncomplete(snapshot: CodeStateSnapshot): boolean {
  return snapshot.completeness.skippedOversizedFiles > 0
    || (snapshot.completeness.unreadableFiles ?? 0) > 0
    || snapshot.completeness.removalScanDeferred;
}

/**
 * Every project shares memorix.db, so a long refresh transaction stalls all
 * clients. A refresh within the row limit is published at once; a larger one is
 * split into steps that each hold the write lock for about REFRESH_STEP_MS.
 */
const REFRESH_SINGLE_STEP_ROWS = 8_000;
const REFRESH_STEP_MS = 400;
/** Pause between steps, long enough for a waiting writer to take the lock. */
const REFRESH_STEP_PAUSE_MS = 15;
const REFRESH_INSERT_ROWS = 500;

function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < items.length; start += size) chunks.push(items.slice(start, start + size));
  return chunks;
}

/** The published graph a scan started from. Each committed refresh step moves it forward. */
export interface CodeGraphRefreshBase {
  snapshotId?: string;
  revision?: string;
}

export interface CodeGraphRefreshInput {
  changed: CodeGraphFileDelta[];
  metadataOnly: CodeFile[];
  removedFileIds: string[];
  preserveEdgesFromFileIds: string[];
  /** Files whose compiler facts are replaced, including dependents of changed files. */
  semanticPaths: string[];
  /** Compiler output for semanticPaths, or the message of a failed compilation. */
  semantic?: SemanticSlice | { error: string };
  snapshot: CodeStateSnapshotInput;
}

interface SemanticSlice {
  symbols: CodeSymbol[];
  edges: CodeEdge[];
  diagnostics?: Array<{ path: string; message: string }>;
}

export class CodeGraphStore {
  private db: any = null;
  private dataDir: string | null = null;

  async init(dataDir: string): Promise<void> {
    this.dataDir = dataDir;
    this.db = retrySqliteBusySync(() => getDatabase(dataDir), 'CodeGraphStore init');
  }

  /** Data directory shared with the rest of the local project evidence stores. */
  getDataDir(): string {
    if (!this.dataDir) throw new Error('CodeGraphStore is not initialized');
    return this.dataDir;
  }

  upsertFiles(files: CodeFile[]): void {
    if (files.length === 0) return;
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO code_files
        (id, projectId, path, language, contentHash, mtimeMs, sizeBytes, indexedAt, gitCommit, source, parserError)
      VALUES
        (@id, @projectId, @path, @language, @contentHash, @mtimeMs, @sizeBytes, @indexedAt, @gitCommit, @source, @parserError)
    `);
    const tx = this.db.transaction((items: CodeFile[]) => {
      for (const file of items) {
        stmt.run({
          id: file.id,
          projectId: file.projectId,
          path: normalizeCodePath(file.path),
          language: file.language ?? null,
          contentHash: file.contentHash,
          mtimeMs: file.mtimeMs ?? null,
          sizeBytes: file.sizeBytes ?? null,
          indexedAt: file.indexedAt,
          gitCommit: file.gitCommit ?? null,
          source: file.source ?? null,
          parserError: file.parserError ?? null,
        });
      }
    });
    retrySqliteBusySync(() => tx(files), 'CodeGraphStore upsertFiles');
  }

  upsertSymbols(symbols: CodeSymbol[]): void {
    if (symbols.length === 0) return;
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO code_symbols
        (id, projectId, fileId, path, name, qualifiedName, kind, startLine, endLine, signature, contentHash, indexedAt, stale, source)
      VALUES
        (@id, @projectId, @fileId, @path, @name, @qualifiedName, @kind, @startLine, @endLine, @signature, @contentHash, @indexedAt, @stale, @source)
    `);
    const tx = this.db.transaction((items: CodeSymbol[]) => {
      for (const symbol of items) {
        stmt.run({
          id: symbol.id,
          projectId: symbol.projectId,
          fileId: symbol.fileId,
          path: normalizeCodePath(symbol.path),
          name: symbol.name,
          qualifiedName: symbol.qualifiedName,
          kind: symbol.kind,
          startLine: symbol.startLine ?? null,
          endLine: symbol.endLine ?? null,
          signature: symbol.signature ?? null,
          contentHash: symbol.contentHash ?? null,
          indexedAt: symbol.indexedAt,
          stale: symbol.stale ? 1 : 0,
          source: symbol.source ?? null,
        });
      }
    });
    retrySqliteBusySync(() => tx(symbols), 'CodeGraphStore upsertSymbols');
  }

  upsertEdges(edges: CodeEdge[]): void {
    if (edges.length === 0) return;
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO code_edges
        (id, projectId, fromSymbolId, toSymbolId, fromFileId, toFileId, type, confidence, evidence, indexedAt, source)
      VALUES
        (@id, @projectId, @fromSymbolId, @toSymbolId, @fromFileId, @toFileId, @type, @confidence, @evidence, @indexedAt, @source)
    `);
    const tx = this.db.transaction((items: CodeEdge[]) => {
      for (const edge of items) {
        stmt.run({
          id: edge.id,
          projectId: edge.projectId,
          fromSymbolId: edge.fromSymbolId ?? null,
          toSymbolId: edge.toSymbolId ?? null,
          fromFileId: edge.fromFileId ?? null,
          toFileId: edge.toFileId ?? null,
          type: edge.type,
          confidence: edge.confidence,
          evidence: edge.evidence ?? null,
          indexedAt: edge.indexedAt,
          source: edge.source ?? null,
        });
      }
    });
    retrySqliteBusySync(() => tx(edges), 'CodeGraphStore upsertEdges');
  }

  replaceProjectIndex(
    projectId: string,
    index: { files: CodeFile[]; symbols: CodeSymbol[]; edges: CodeEdge[] },
  ): void {
    const deleteEdges = this.db.prepare(`DELETE FROM code_edges WHERE projectId = ?`);
    const staleSymbols = this.db.prepare(`UPDATE code_symbols SET stale = 1 WHERE projectId = ?`);
    const deleteFiles = this.db.prepare(`DELETE FROM code_files WHERE projectId = ?`);
    const insertFile = this.db.prepare(`
      INSERT OR REPLACE INTO code_files
        (id, projectId, path, language, contentHash, mtimeMs, sizeBytes, indexedAt, gitCommit, source, parserError)
      VALUES
        (@id, @projectId, @path, @language, @contentHash, @mtimeMs, @sizeBytes, @indexedAt, @gitCommit, @source, @parserError)
    `);
    const insertSymbol = this.db.prepare(`
      INSERT OR REPLACE INTO code_symbols
        (id, projectId, fileId, path, name, qualifiedName, kind, startLine, endLine, signature, contentHash, indexedAt, stale, source)
      VALUES
        (@id, @projectId, @fileId, @path, @name, @qualifiedName, @kind, @startLine, @endLine, @signature, @contentHash, @indexedAt, @stale, @source)
    `);
    const insertEdge = this.db.prepare(`
      INSERT OR REPLACE INTO code_edges
        (id, projectId, fromSymbolId, toSymbolId, fromFileId, toFileId, type, confidence, evidence, indexedAt, source)
      VALUES
        (@id, @projectId, @fromSymbolId, @toSymbolId, @fromFileId, @toFileId, @type, @confidence, @evidence, @indexedAt, @source)
    `);

    const tx = this.db.transaction(() => {
      deleteEdges.run(projectId);
      staleSymbols.run(projectId);
      deleteFiles.run(projectId);

      for (const file of index.files) {
        insertFile.run({
          id: file.id,
          projectId: file.projectId,
          path: normalizeCodePath(file.path),
          language: file.language ?? null,
          contentHash: file.contentHash,
          mtimeMs: file.mtimeMs ?? null,
          sizeBytes: file.sizeBytes ?? null,
          indexedAt: file.indexedAt,
          gitCommit: file.gitCommit ?? null,
          source: file.source ?? null,
          parserError: file.parserError ?? null,
        });
      }

      for (const symbol of index.symbols) {
        insertSymbol.run({
          id: symbol.id,
          projectId: symbol.projectId,
          fileId: symbol.fileId,
          path: normalizeCodePath(symbol.path),
          name: symbol.name,
          qualifiedName: symbol.qualifiedName,
          kind: symbol.kind,
          startLine: symbol.startLine ?? null,
          endLine: symbol.endLine ?? null,
          signature: symbol.signature ?? null,
          contentHash: symbol.contentHash ?? null,
          indexedAt: symbol.indexedAt,
          stale: 0,
          source: symbol.source ?? null,
        });
      }

      for (const edge of index.edges) {
        insertEdge.run({
          id: edge.id,
          projectId: edge.projectId,
          fromSymbolId: edge.fromSymbolId ?? null,
          toSymbolId: edge.toSymbolId ?? null,
          fromFileId: edge.fromFileId ?? null,
          toFileId: edge.toFileId ?? null,
          type: edge.type,
          confidence: edge.confidence,
          evidence: edge.evidence ?? null,
          indexedAt: edge.indexedAt,
          source: edge.source ?? null,
        });
      }
    });

    retrySqliteBusySync(() => tx(), 'CodeGraphStore replaceProjectIndex');
    this.reconcileLocalImportTargets(projectId);
  }

  /**
   * Reconcile only files whose source changed plus files that disappeared.
   * Refs tied to replaced sources become stale instead of being silently kept.
   */
  applyFileDeltas(
    projectId: string,
    input: {
      changed: CodeGraphFileDelta[];
      metadataOnly?: CodeFile[];
      removedFileIds?: string[];
      preserveEdgesFromFileIds?: string[];
      /** More deltas follow; the last step of the refresh resolves the imports. */
      deferImports?: boolean;
    },
  ): void {
    const changed = input.changed.filter((delta) => delta.file.projectId === projectId);
    const metadataOnly = (input.metadataOnly ?? []).filter((file) => file.projectId === projectId);
    const removedFileIds = input.removedFileIds ?? [];
    const preservedFileIds = JSON.stringify(input.preserveEdgesFromFileIds ?? []);
    if (changed.length === 0 && metadataOnly.length === 0 && removedFileIds.length === 0) {
      if (!input.deferImports) this.reconcileLocalImportTargets(projectId);
      return;
    }

    const staleRefsForFile = this.db.prepare(`
      UPDATE observation_code_refs
      SET status = 'stale', updatedAt = ?
      WHERE projectId = ? AND (
        fileId = ? OR symbolId IN (
          SELECT id FROM code_symbols WHERE projectId = ? AND fileId = ?
        )
      )
    `);
    const deleteEdgesFromFile = this.db.prepare(`
      DELETE FROM code_edges
      WHERE projectId = ? AND fromFileId = ?
    `);
    const clearImportTargetsForFile = this.db.prepare(`
      UPDATE code_edges
      SET toFileId = NULL
      WHERE projectId = ? AND toFileId = ? AND type = 'imports'
        AND ${EDGE_SOURCE_FILE} NOT IN (SELECT value FROM json_each(?))
    `);
    const deleteOtherIncomingEdgesForFile = this.db.prepare(`
      DELETE FROM code_edges
      WHERE projectId = ? AND toFileId = ? AND type != 'imports'
        AND ${EDGE_SOURCE_FILE} NOT IN (SELECT value FROM json_each(?))
    `);
    const deleteSymbolsForFile = this.db.prepare(`DELETE FROM code_symbols WHERE projectId = ? AND fileId = ?`);
    const deleteFile = this.db.prepare(`DELETE FROM code_files WHERE projectId = ? AND id = ?`);
    const upsertFile = this.db.prepare(`
      INSERT OR REPLACE INTO code_files
        (id, projectId, path, language, contentHash, mtimeMs, sizeBytes, indexedAt, gitCommit, source, parserError)
      VALUES
        (@id, @projectId, @path, @language, @contentHash, @mtimeMs, @sizeBytes, @indexedAt, @gitCommit, @source, @parserError)
    `);
    const upsertSymbol = this.db.prepare(`
      INSERT OR REPLACE INTO code_symbols
        (id, projectId, fileId, path, name, qualifiedName, kind, startLine, endLine, signature, contentHash, indexedAt, stale, source)
      VALUES
        (@id, @projectId, @fileId, @path, @name, @qualifiedName, @kind, @startLine, @endLine, @signature, @contentHash, @indexedAt, @stale, @source)
    `);
    const upsertEdge = this.db.prepare(`
      INSERT OR REPLACE INTO code_edges
        (id, projectId, fromSymbolId, toSymbolId, fromFileId, toFileId, type, confidence, evidence, indexedAt, source)
      VALUES
        (@id, @projectId, @fromSymbolId, @toSymbolId, @fromFileId, @toFileId, @type, @confidence, @evidence, @indexedAt, @source)
    `);
    const writeFile = (file: CodeFile) => upsertFile.run({
      id: file.id,
      projectId: file.projectId,
      path: normalizeCodePath(file.path),
      language: file.language ?? null,
      contentHash: file.contentHash,
      mtimeMs: file.mtimeMs ?? null,
      sizeBytes: file.sizeBytes ?? null,
      indexedAt: file.indexedAt,
      gitCommit: file.gitCommit ?? null,
      source: file.source ?? null,
      parserError: file.parserError ?? null,
    });

    const tx = this.db.transaction(() => {
      const staleAt = new Date().toISOString();
      for (const fileId of removedFileIds) {
        staleRefsForFile.run(staleAt, projectId, fileId, projectId, fileId);
        deleteEdgesFromFile.run(projectId, fileId);
        clearImportTargetsForFile.run(projectId, fileId, '[]');
        deleteOtherIncomingEdgesForFile.run(projectId, fileId, '[]');
        deleteSymbolsForFile.run(projectId, fileId);
        deleteFile.run(projectId, fileId);
      }

      for (const delta of changed) {
        const fileId = delta.file.id;
        staleRefsForFile.run(staleAt, projectId, fileId, projectId, fileId);
        deleteEdgesFromFile.run(projectId, fileId);
        clearImportTargetsForFile.run(projectId, fileId, preservedFileIds);
        deleteOtherIncomingEdgesForFile.run(projectId, fileId, preservedFileIds);
        deleteSymbolsForFile.run(projectId, fileId);
        writeFile(delta.file);

        for (const symbol of delta.symbols) {
          upsertSymbol.run({
            id: symbol.id,
            projectId: symbol.projectId,
            fileId: symbol.fileId,
            path: normalizeCodePath(symbol.path),
            name: symbol.name,
            qualifiedName: symbol.qualifiedName,
            kind: symbol.kind,
            startLine: symbol.startLine ?? null,
            endLine: symbol.endLine ?? null,
            signature: symbol.signature ?? null,
            contentHash: symbol.contentHash ?? null,
            indexedAt: symbol.indexedAt,
            stale: symbol.stale ? 1 : 0,
            source: symbol.source ?? null,
          });
        }

        for (const edge of delta.edges) {
          upsertEdge.run({
            id: edge.id,
            projectId: edge.projectId,
            fromSymbolId: edge.fromSymbolId ?? null,
            toSymbolId: edge.toSymbolId ?? null,
            fromFileId: edge.fromFileId ?? null,
            toFileId: edge.toFileId ?? null,
            type: edge.type,
            confidence: edge.confidence,
            evidence: edge.evidence ?? null,
            indexedAt: edge.indexedAt,
            source: edge.source ?? null,
          });
        }
      }

      for (const file of metadataOnly) writeFile(file);
    });
    retrySqliteBusySync(() => tx(), 'CodeGraphStore applyFileDeltas');
    if (!input.deferImports) this.reconcileLocalImportTargets(projectId);
  }

  upsertObservationRefs(refs: ObservationCodeRef[]): void {
    if (refs.length === 0) return;
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO observation_code_refs
        (id, projectId, observationId, fileId, symbolId, capturedFileHash, capturedSymbolHash, status, reason, createdAt, updatedAt, snapshotId)
      VALUES
        (@id, @projectId, @observationId, @fileId, @symbolId, @capturedFileHash, @capturedSymbolHash, @status, @reason, @createdAt, @updatedAt, @snapshotId)
    `);
    const tx = this.db.transaction((items: ObservationCodeRef[]) => {
      for (const ref of items) {
        stmt.run({
          id: ref.id,
          projectId: ref.projectId,
          observationId: ref.observationId,
          fileId: ref.fileId ?? null,
          symbolId: ref.symbolId ?? null,
          capturedFileHash: ref.capturedFileHash ?? null,
          capturedSymbolHash: ref.capturedSymbolHash ?? null,
          status: ref.status,
          reason: ref.reason ?? null,
          createdAt: ref.createdAt,
          updatedAt: ref.updatedAt ?? null,
          snapshotId: ref.snapshotId ?? this.latestSnapshot(ref.projectId)?.id ?? null,
        });
      }
    });
    retrySqliteBusySync(() => tx(refs), 'CodeGraphStore upsertObservationRefs');
  }

  replaceObservationRefs(projectId: string, observationId: number, refs: ObservationCodeRef[]): void {
    const deleteRefs = this.db.prepare(`
      DELETE FROM observation_code_refs
      WHERE projectId = ? AND observationId = ?
    `);
    const insertRef = this.db.prepare(`
      INSERT OR REPLACE INTO observation_code_refs
        (id, projectId, observationId, fileId, symbolId, capturedFileHash, capturedSymbolHash, status, reason, createdAt, updatedAt, snapshotId)
      VALUES
        (@id, @projectId, @observationId, @fileId, @symbolId, @capturedFileHash, @capturedSymbolHash, @status, @reason, @createdAt, @updatedAt, @snapshotId)
    `);
    const tx = this.db.transaction(() => {
      deleteRefs.run(projectId, observationId);
      for (const ref of refs) {
        insertRef.run({
          id: ref.id,
          projectId: ref.projectId,
          observationId: ref.observationId,
          fileId: ref.fileId ?? null,
          symbolId: ref.symbolId ?? null,
          capturedFileHash: ref.capturedFileHash ?? null,
          capturedSymbolHash: ref.capturedSymbolHash ?? null,
          status: ref.status,
          reason: ref.reason ?? null,
          createdAt: ref.createdAt,
          updatedAt: ref.updatedAt ?? null,
          snapshotId: ref.snapshotId ?? this.latestSnapshot(ref.projectId)?.id ?? null,
        });
      }
    });
    tx();
  }

  /**
   * Lite import extraction records the original import text first. Resolve only
   * local relative imports against the current index after each refresh, so an
   * added or removed target cannot leave a fabricated file-to-file relation.
   */
  reconcileLocalImportTargets(projectId: string): void {
    const fileById = new Map(this.listFiles(projectId).map(file => [file.id, file]));
    const fileByPath = new Map([...fileById.values()].map(file => [file.path, file]));
    const imports = this.db.prepare(`
      SELECT id, fromFileId, toFileId, evidence FROM code_edges WHERE projectId = ? AND type = 'imports'
    `);
    const update = this.db.prepare('UPDATE code_edges SET toFileId = ? WHERE id = ?');
    const tx = this.db.transaction(() => {
      for (const edge of imports.all(projectId)) {
        if (!edge.fromFileId) continue;
        const source = fileById.get(edge.fromFileId);
        const target = source
          ? resolveRelativeImportTarget(source.path, edge.evidence ?? undefined, fileByPath)?.id ?? null
          : null;
        if (target !== (edge.toFileId ?? null)) update.run(target, edge.id);
      }
    });
    retrySqliteBusySync(() => tx(), 'CodeGraphStore reconcileLocalImportTargets');
  }

  getFile(projectId: string, path: string): CodeFile | null {
    const row = this.db.prepare(`SELECT * FROM code_files WHERE projectId = ? AND path = ?`).get(projectId, normalizeCodePath(path));
    return row ? rowToFile(row) : null;
  }

  /** Predict whether the next delta would remove the last compiler symbol. */
  hasRetainedSemanticSymbols(projectId: string, replaced: ReadonlySet<string>): boolean {
    const rows = this.db.prepare(`
      SELECT DISTINCT fileId FROM code_symbols
      WHERE projectId = ? AND stale = 0 AND source = 'typescript-compiler'
    `).all(projectId);
    return rows.some((row: { fileId: string }) => !replaced.has(row.fileId));
  }

  listFiles(projectId: string): CodeFile[] {
    return this.db.prepare(`SELECT * FROM code_files WHERE projectId = ? ORDER BY path`).all(projectId).map(rowToFile);
  }

  /** Symbols and edges always describe the latest snapshot, so it is added on read instead of rewriting every row. */
  private latestSnapshotStamp<T extends CodeSymbol | CodeEdge>(projectId: string, toRecord: (row: any) => T): (row: any) => T {
    const latest = this.latestSnapshot(projectId);
    if (!latest) return row => toRecord(row);
    return row => ({ ...toRecord(row), snapshotId: latest.id, sourceEpoch: latest.sourceEpoch });
  }

  findSymbols(projectId: string, query: string, limit = 20): CodeSymbol[] {
    const like = `%${query.trim()}%`;
    return this.db.prepare(`
      SELECT * FROM code_symbols
      WHERE projectId = ? AND stale = 0 AND (name LIKE ? OR qualifiedName LIKE ? OR path LIKE ?)
      ORDER BY path, startLine
      LIMIT ?
    `).all(projectId, like, like, like, limit).map(this.latestSnapshotStamp(projectId, rowToSymbol));
  }

  listSymbols(projectId: string): CodeSymbol[] {
    return this.db.prepare(`
      SELECT * FROM code_symbols
      WHERE projectId = ? AND stale = 0
      ORDER BY path, startLine
    `).all(projectId).map(this.latestSnapshotStamp(projectId, rowToSymbol));
  }

  findSymbolsByNames(projectId: string, names: string[], fileIds: string[] = []): CodeSymbol[] {
    const candidates = [...new Set(names.map(name => name.trim()).filter(Boolean))];
    if (candidates.length === 0) return [];
    const candidateJson = JSON.stringify(candidates);
    const hintedFiles = [...new Set(fileIds.map(fileId => fileId.trim()).filter(Boolean))];
    if (hintedFiles.length > 0) {
      return this.db.prepare(`
        SELECT * FROM code_symbols
        WHERE projectId = ?
          AND stale = 0
          AND name IN (SELECT value FROM json_each(?))
          AND fileId IN (SELECT value FROM json_each(?))
        ORDER BY path, startLine
      `).all(projectId, candidateJson, JSON.stringify(hintedFiles)).map(this.latestSnapshotStamp(projectId, rowToSymbol));
    }

    return this.db.prepare(`
      SELECT symbols.*
      FROM code_symbols AS symbols
      INNER JOIN (
        SELECT name
        FROM code_symbols
        WHERE projectId = ?
          AND stale = 0
          AND name IN (SELECT value FROM json_each(?))
        GROUP BY name
        HAVING COUNT(*) = 1
      ) AS unambiguous ON unambiguous.name = symbols.name
      WHERE symbols.projectId = ? AND symbols.stale = 0
      ORDER BY symbols.path, symbols.startLine
    `).all(projectId, candidateJson, projectId).map(this.latestSnapshotStamp(projectId, rowToSymbol));
  }

  listSymbolsForFile(fileId: string): CodeSymbol[] {
    const rows = this.db.prepare(`SELECT * FROM code_symbols WHERE fileId = ? AND stale = 0 ORDER BY startLine`).all(fileId);
    return rows.length === 0 ? [] : rows.map(this.latestSnapshotStamp(rows[0].projectId, rowToSymbol));
  }

  listEdges(projectId: string): CodeEdge[] {
    return this.db.prepare(`SELECT * FROM code_edges WHERE projectId = ? ORDER BY type, id`).all(projectId).map(this.latestSnapshotStamp(projectId, rowToEdge));
  }

  /** Return direct importers before a refresh clears their old target IDs. */
  listImportDependentPaths(projectId: string, paths: string[], candidatePaths: string[] = []): string[] {
    const normalized = [...new Set(paths.map(normalizeCodePath).filter(Boolean))];
    if (normalized.length === 0) return [];
    const files = this.listFiles(projectId);
    const fileIds = files
      .filter(file => normalized.includes(file.path))
      .map(file => file.id);
    const fileById = new Map(files.map(file => [file.id, file]));
    const fileByPath = new Map(files.map(file => [file.path, file]));
    for (const path of candidatePaths.map(normalizeCodePath).filter(Boolean)) {
      if (!fileByPath.has(path)) {
        fileByPath.set(path, {
          id: `candidate:${path}`,
          projectId,
          path,
          contentHash: '',
          indexedAt: '',
        });
      }
    }
    // No DISTINCT here or below: SQLite would walk every edge in fromFileId order.
    const rows = this.db.prepare(`
      SELECT fromFileId, evidence
      FROM code_edges
      WHERE projectId = ? AND type = 'imports'
    `).all(projectId) as Array<{ fromFileId?: string; evidence?: string }>;
    const wanted = new Set(normalized);
    const dependents = new Set<string>();
    const queue = [...normalized];
    while (queue.length > 0) {
      const targetPath = queue.shift()!;
      for (const row of rows) {
        const source = row.fromFileId ? fileById.get(row.fromFileId) : undefined;
        if (!source || source.path === targetPath || dependents.has(source.path)) continue;
        const target = resolveRelativeImportTarget(source.path, row.evidence, fileByPath);
        if (!target || !wanted.has(target.path)) continue;
        dependents.add(source.path);
        if (!wanted.has(source.path)) {
          wanted.add(source.path);
          queue.push(source.path);
        }
      }
    }
    if (fileIds.length > 0) {
      const placeholders = fileIds.map(() => '?').join(', ');
      const exactRows = this.db.prepare(`
        SELECT fromFileId
        FROM code_edges
        WHERE projectId = ? AND type = 'imports' AND toFileId IN (${placeholders})
      `).all(projectId, ...fileIds) as Array<{ fromFileId?: string }>;
      for (const row of exactRows) {
        const source = row.fromFileId ? fileById.get(row.fromFileId) : undefined;
        if (source) dependents.add(source.path);
      }
    }
    return [...dependents].sort();
  }

  /** Replace only the semantic slice touched by a change, in one transaction. */
  replaceSemanticSlice(
    projectId: string,
    affectedPaths: string[],
    input: SemanticSlice,
    preserveFromFileIds: string[] = [],
  ): void {
    const files = this.filesAtPaths(projectId, affectedPaths);
    if (files.length === 0) return;
    const fileIds = new Set(files.map(file => file.id));
    this.db.transaction(() => {
      this.clearSemanticFiles(projectId, files, input, preserveFromFileIds);
      this.insertSemanticSymbols(input.symbols.filter(symbol => fileIds.has(symbol.fileId)));
      this.insertSemanticEdges(input.edges);
      this.deleteDanglingPreservedEdges(projectId, preserveFromFileIds);
    })();
  }

  private filesAtPaths(projectId: string, paths: string[]): CodeFile[] {
    const wanted = new Set(paths.map(normalizeCodePath).filter(Boolean));
    return wanted.size === 0 ? [] : this.listFiles(projectId).filter(file => wanted.has(file.path));
  }

  private clearSemanticFiles(
    projectId: string,
    files: CodeFile[],
    input: SemanticSlice,
    preserveFromFileIds: string[],
  ): void {
    const fileIds = JSON.stringify(files.map(file => file.id));
    const preservedFileIds = JSON.stringify(preserveFromFileIds);
    this.db.prepare(`
      UPDATE observation_code_refs SET status = 'stale', updatedAt = ?
      WHERE projectId = ? AND (fileId IN (SELECT value FROM json_each(?)) OR symbolId IN (
        SELECT id FROM code_symbols WHERE projectId = ? AND fileId IN (SELECT value FROM json_each(?))
      ))
    `).run(new Date().toISOString(), projectId, fileIds, projectId, fileIds);
    // One statement per endpoint lets SQLite use the matching index instead of
    // scanning every edge of the project.
    for (const [endpoint, targets] of [
      ['fromFileId', 'SELECT value FROM json_each(?)'],
      ['toFileId', 'SELECT value FROM json_each(?)'],
      ['fromSymbolId', 'SELECT id FROM code_symbols WHERE fileId IN (SELECT value FROM json_each(?))'],
      ['toSymbolId', 'SELECT id FROM code_symbols WHERE fileId IN (SELECT value FROM json_each(?))'],
    ]) {
      this.db.prepare(`
        DELETE FROM code_edges
        WHERE projectId = ? AND ${endpoint} IN (${targets})
          AND (source IS NULL OR source IN ('lite-regex', 'typescript-compiler'))
          AND ${EDGE_SOURCE_FILE} NOT IN (SELECT value FROM json_each(?))
      `).run(projectId, fileIds, preservedFileIds);
    }
    this.db.prepare('DELETE FROM code_symbols WHERE projectId = ? AND fileId IN (SELECT value FROM json_each(?))')
      .run(projectId, fileIds);
    const diagnosticsByPath = new Map((input.diagnostics ?? []).map(item => [normalizeCodePath(item.path), item.message]));
    const updateFile = this.db.prepare('UPDATE code_files SET source = ?, parserError = ? WHERE projectId = ? AND id = ?');
    for (const file of files) {
      updateFile.run('typescript-compiler', diagnosticsByPath.get(file.path) ?? null, projectId, file.id);
    }
  }

  private insertSemanticSymbols(symbols: CodeSymbol[]): void {
    this.upsertSymbols(symbols.map(symbol => ({ ...symbol, source: symbol.source ?? 'typescript-compiler' })));
  }

  private insertSemanticEdges(edges: CodeEdge[]): void {
    this.upsertEdges(edges.map(edge => ({ ...edge, source: edge.source ?? 'typescript-compiler' })));
  }

  private deleteDanglingPreservedEdges(projectId: string, preserveFromFileIds: string[]): void {
    if (preserveFromFileIds.length === 0) return;
    this.db.prepare(`
      DELETE FROM code_edges
      WHERE projectId = ? AND (source IS NULL OR source IN ('lite-regex', 'typescript-compiler'))
        AND ${EDGE_SOURCE_FILE} IN (SELECT value FROM json_each(?))
        AND toSymbolId IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM code_symbols WHERE projectId = code_edges.projectId AND id = toSymbolId
        )
    `).run(projectId, JSON.stringify(preserveFromFileIds));
  }

  readRefreshBase(projectId: string): CodeGraphRefreshBase {
    const revision = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(`codegraph_revision:${projectId}`)?.value;
    return { snapshotId: this.latestSnapshot(projectId)?.id, revision };
  }

  /** Commit one refresh step, unless another refresh has written since this one scanned. */
  private commitRefreshStep<T>(projectId: string, base: CodeGraphRefreshBase, step: () => T): T {
    const tx = this.db.transaction(() => {
      const current = this.readRefreshBase(projectId);
      if (current.snapshotId !== base.snapshotId || current.revision !== base.revision) {
        throw new Error('CodeGraph snapshot changed during scan. Retry the refresh against the newer snapshot.');
      }
      const result = step();
      this.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
        .run(`codegraph_revision:${projectId}`, randomUUID());
      return { result, next: this.readRefreshBase(projectId) };
    });
    const { result, next } = retrySqliteBusySync(() => tx.immediate(), 'CodeGraphStore commitRefreshStep') as
      { result: T; next: CodeGraphRefreshBase };
    Object.assign(base, next);
    return result;
  }

  /**
   * Publish a scan. A normal edit is one transaction, so readers see either the
   * old graph or the new one. A rewrite too large for that is split into short
   * steps, and the last snapshot is marked incomplete until the final step.
   *
   * There is nothing to recover after an interruption: every file is replaced
   * whole, untouched files keep their old hash, and files still waiting for
   * compiler facts have no mtime. The next scan picks up both kinds again.
   */
  async publishRefresh(
    projectId: string,
    base: CodeGraphRefreshBase,
    input: CodeGraphRefreshInput,
  ): Promise<CodeStateSnapshot> {
    const { changed, metadataOnly, removedFileIds, preserveEdgesFromFileIds, semanticPaths, semantic } = input;
    const files = this.listFiles(projectId);
    const pending = new Set(semanticPaths.map(normalizeCodePath));
    const slice = semantic && !('error' in semantic) ? semantic : undefined;
    const rows = metadataOnly.length
      + changed.reduce((sum, delta) => sum + delta.symbols.length + delta.edges.length, 0)
      + (slice ? slice.symbols.length + slice.edges.length : 0)
      + this.countGraphRows(projectId, [
        ...removedFileIds,
        ...changed.map(delta => delta.file.id),
        ...files.filter(file => pending.has(file.path)).map(file => file.id),
      ]);

    if (rows <= REFRESH_SINGLE_STEP_ROWS) {
      return this.commitRefreshStep(projectId, base, () => {
        this.applyFileDeltas(projectId, { changed, metadataOnly, removedFileIds, preserveEdgesFromFileIds });
        this.publishSemantic(projectId, input);
        return this.recordCodeStateSnapshot(input.snapshot);
      });
    }

    /** Publish items in order, committing and releasing the lock whenever a step has used its time. */
    const inSteps = async <T>(items: T[], publish: (item: T) => void) => {
      for (let done = 0; done < items.length;) {
        done = this.commitRefreshStep(projectId, base, () => {
          const deadline = performance.now() + REFRESH_STEP_MS;
          let next = done;
          do publish(items[next++]); while (next < items.length && performance.now() < deadline);
          return next;
        });
        await new Promise(resolve => setTimeout(resolve, REFRESH_STEP_PAUSE_MS));
      }
    };
    const mtimes = new Map(files.map(file => [file.path, file.mtimeMs]));
    for (const file of [...changed.map(delta => delta.file), ...metadataOnly]) {
      mtimes.set(normalizeCodePath(file.path), file.mtimeMs);
    }
    const untilCompiled = (file: CodeFile): CodeFile =>
      pending.has(normalizeCodePath(file.path)) ? { ...file, mtimeMs: undefined } : file;

    this.commitRefreshStep(projectId, base, () => {
      this.db.prepare(`
        UPDATE code_state_snapshots
        SET completenessJson = json_set(completenessJson, '$.removalScanDeferred', json('true')) WHERE id = ?
      `).run(base.snapshotId ?? null);
      this.setFileMtimes(projectId, semanticPaths, () => undefined);
    });
    await inSteps(removedFileIds, fileId =>
      this.applyFileDeltas(projectId, { changed: [], removedFileIds: [fileId], deferImports: true }));
    await inSteps(changed, delta => this.applyFileDeltas(projectId, {
      changed: [{ ...delta, file: untilCompiled(delta.file) }], preserveEdgesFromFileIds, deferImports: true,
    }));
    await inSteps(chunk(metadataOnly, REFRESH_INSERT_ROWS), batch =>
      this.applyFileDeltas(projectId, { changed: [], metadataOnly: batch.map(untilCompiled), deferImports: true }));
    if (slice) {
      const affected = this.filesAtPaths(projectId, semanticPaths);
      const affectedIds = new Set(affected.map(file => file.id));
      const symbols = slice.symbols.filter(symbol => affectedIds.has(symbol.fileId));
      // Clear every affected file before inserting anything: clearing a file also
      // drops its incoming edges, including ones an earlier step just wrote.
      await inSteps(affected, file => this.clearSemanticFiles(projectId, [file], slice, preserveEdgesFromFileIds));
      await inSteps(chunk(symbols, REFRESH_INSERT_ROWS), batch => this.insertSemanticSymbols(batch));
      await inSteps(chunk(slice.edges, REFRESH_INSERT_ROWS), batch => this.insertSemanticEdges(batch));
    }
    return this.commitRefreshStep(projectId, base, () => {
      if (slice) this.deleteDanglingPreservedEdges(projectId, preserveEdgesFromFileIds);
      else this.publishSemantic(projectId, input);
      this.reconcileLocalImportTargets(projectId);
      this.setFileMtimes(projectId, semanticPaths, path => mtimes.get(path));
      return this.recordCodeStateSnapshot(input.snapshot);
    });
  }

  /** Replace compiler facts, or mark the old ones failed when compilation did not finish. */
  private publishSemantic(projectId: string, input: CodeGraphRefreshInput): void {
    const { semantic, semanticPaths, preserveEdgesFromFileIds } = input;
    if (!semantic) return;
    if ('error' in semantic) {
      this.markSemanticSliceFailed(projectId, semanticPaths, semantic.error, preserveEdgesFromFileIds);
    } else {
      this.replaceSemanticSlice(projectId, semanticPaths, semantic, preserveEdgesFromFileIds);
    }
  }

  private setFileMtimes(projectId: string, paths: string[], mtimeOf: (path: string) => number | undefined): void {
    const update = this.db.prepare('UPDATE code_files SET mtimeMs = ? WHERE projectId = ? AND path = ?');
    for (const path of paths.map(normalizeCodePath)) update.run(mtimeOf(path) ?? null, projectId, path);
  }

  /** Upper estimate of the symbols and edges that replacing these files would delete. */
  private countGraphRows(projectId: string, fileIds: string[]): number {
    const inFiles = 'IN (SELECT value FROM json_each(@fileIds))';
    const inSymbols = `IN (SELECT id FROM code_symbols WHERE projectId = @projectId AND fileId ${inFiles})`;
    const count = (table: string, condition: string): number => Number(this.db.prepare(
      `SELECT COUNT(*) AS count FROM ${table} WHERE projectId = @projectId AND ${condition}`,
    ).get({ projectId, fileIds: JSON.stringify(fileIds) }).count);
    return count('code_symbols', `fileId ${inFiles}`)
      + Math.max(count('code_edges', `fromFileId ${inFiles}`), count('code_edges', `fromSymbolId ${inSymbols}`))
      + Math.max(count('code_edges', `toFileId ${inFiles}`), count('code_edges', `toSymbolId ${inSymbols}`));
  }

  /** Record a semantic refresh failure without presenting the old facts as current. */
  markSemanticSliceFailed(projectId: string, affectedPaths: string[], message: string, preserveFromFileIds: string[] = []): void {
    const normalizedPaths = [...new Set(affectedPaths.map(normalizeCodePath).filter(Boolean))];
    const fileRows = this.listFiles(projectId).filter(file => normalizedPaths.includes(file.path));
    const fileIds = fileRows.map(file => file.id);
    const filePlaceholders = fileIds.map(() => '?').join(', ');
    const staleRefs = fileIds.length > 0
      ? this.db.prepare(`
        UPDATE observation_code_refs SET status = 'stale', updatedAt = ?
        WHERE projectId = ? AND (fileId IN (${filePlaceholders}) OR symbolId IN (
          SELECT id FROM code_symbols WHERE projectId = ? AND fileId IN (${filePlaceholders})
        ))
      `)
      : undefined;
    const staleSymbols = fileIds.length > 0
      ? this.db.prepare(`
        UPDATE code_symbols SET stale = 1
        WHERE projectId = ? AND source = 'typescript-compiler' AND fileId IN (${filePlaceholders})
      `)
      : undefined;
    const updateFiles = fileIds.length > 0
      ? this.db.prepare(`
        UPDATE code_files SET parserError = ?
        WHERE projectId = ? AND id IN (${filePlaceholders})
      `)
      : undefined;
    const affectedEdgeClause = fileIds.length > 0
      ? `
        OR ((fromFileId IN (${filePlaceholders})
          OR toFileId IN (${filePlaceholders})
          OR fromSymbolId IN (SELECT id FROM code_symbols WHERE projectId = ? AND fileId IN (${filePlaceholders}))
          OR toSymbolId IN (SELECT id FROM code_symbols WHERE projectId = ? AND fileId IN (${filePlaceholders})))
          AND ${EDGE_SOURCE_FILE} NOT IN (SELECT value FROM json_each(?)))
      `
      : '';
    const deleteEdges = this.db.prepare(`
      DELETE FROM code_edges
      WHERE projectId = ? AND source = 'typescript-compiler'
        AND (
          (fromSymbolId IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM code_symbols WHERE projectId = ? AND id = fromSymbolId
          ))
          OR (toSymbolId IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM code_symbols WHERE projectId = ? AND id = toSymbolId
          ))
          ${affectedEdgeClause}
        )
    `);
    const tx = this.db.transaction(() => {
      const failure = `semantic indexing failed: ${message.slice(0, 500)}`;
      if (updateFiles) updateFiles.run(failure, projectId, ...fileIds);
      if (staleRefs) staleRefs.run(new Date().toISOString(), projectId, ...fileIds, projectId, ...fileIds);
      if (staleSymbols) staleSymbols.run(projectId, ...fileIds);
      const edgeParams: unknown[] = [projectId, projectId, projectId];
      if (fileIds.length > 0) {
        edgeParams.push(
          ...fileIds,
          ...fileIds,
          projectId,
          ...fileIds,
          projectId,
          ...fileIds,
          JSON.stringify(preserveFromFileIds),
        );
      }
      deleteEdges.run(...edgeParams);
    });
    retrySqliteBusySync(() => tx(), 'CodeGraphStore markSemanticSliceFailed');
  }

  listObservationRefs(projectId: string, observationId: number): ObservationCodeRef[] {
    return this.db.prepare(`
      SELECT * FROM observation_code_refs
      WHERE projectId = ? AND observationId = ?
      ORDER BY status, id
    `).all(projectId, observationId).map(rowToRef);
  }

  listProjectObservationRefs(projectId: string): ObservationCodeRef[] {
    return this.db.prepare(`
      SELECT * FROM observation_code_refs
      WHERE projectId = ?
      ORDER BY observationId, status, id
    `).all(projectId).map(rowToRef);
  }

  /** Count distinct observations whose binding to these exact files is stale. */
  countStaleObservationRefsForFiles(projectId: string, fileIds: string[]): number {
    const ids = [...new Set(fileIds.filter(Boolean))];
    if (ids.length === 0) return 0;
    const placeholders = ids.map(() => '?').join(', ');
    const row = this.db.prepare(`
      SELECT COUNT(DISTINCT observationId) AS count
      FROM observation_code_refs
      WHERE projectId = ? AND status = 'stale' AND fileId IN (${placeholders})
    `).get(projectId, ...ids);
    return Number(row?.count ?? 0);
  }

  listReferencedSymbols(projectId: string): CodeSymbol[] {
    return this.db.prepare(`
      SELECT DISTINCT symbols.*
      FROM code_symbols AS symbols
      INNER JOIN observation_code_refs AS refs ON refs.symbolId = symbols.id
      WHERE refs.projectId = ? AND symbols.projectId = ? AND symbols.stale = 0
      ORDER BY symbols.path, symbols.startLine
    `).all(projectId, projectId).map(this.latestSnapshotStamp(projectId, rowToSymbol));
  }

  latestSnapshot(projectId: string): CodeStateSnapshot | undefined {
    const row = this.db.prepare(
      'SELECT * FROM code_state_snapshots WHERE projectId = ? ORDER BY sourceEpoch DESC LIMIT 1',
    ).get(projectId);
    return row ? rowToSnapshot(row) : undefined;
  }

  listSnapshots(projectId: string, limit = 20): CodeStateSnapshot[] {
    const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(200, Math.floor(limit))) : 20;
    return this.db.prepare(
      'SELECT * FROM code_state_snapshots WHERE projectId = ? ORDER BY sourceEpoch DESC LIMIT ?',
    ).all(projectId, safeLimit).map(rowToSnapshot);
  }

  listSnapshotFiles(snapshotId: string): CodeStateSnapshotFile[] {
    return this.db.prepare(`
      SELECT snapshotId, projectId, fileId, path, contentHash
      FROM code_state_snapshot_files
      WHERE snapshotId = ?
      ORDER BY path
    `).all(snapshotId).map(rowToSnapshotFile);
  }

  diffSnapshots(projectId: string, fromSnapshotId: string, toSnapshotId: string): CodeStateDiff {
    const snapshots = this.db.prepare(`
      SELECT * FROM code_state_snapshots WHERE id IN (?, ?)
    `).all(fromSnapshotId, toSnapshotId).map(rowToSnapshot) as CodeStateSnapshot[];
    if (snapshots.length !== 2) {
      return { projectId, fromSnapshotId, toSnapshotId, available: false, reason: 'missing-snapshot', changes: [] };
    }
    if (snapshots.some(snapshot => snapshot.projectId !== projectId)) {
      return { projectId, fromSnapshotId, toSnapshotId, available: false, reason: 'project-mismatch', changes: [] };
    }
    if (snapshots.some(snapshotIsIncomplete)) {
      return { projectId, fromSnapshotId, toSnapshotId, available: false, reason: 'incomplete-snapshot', changes: [] };
    }
    const before = this.listSnapshotFiles(fromSnapshotId);
    const after = this.listSnapshotFiles(toSnapshotId);
    if (before.length === 0 || after.length === 0) {
      return {
        projectId,
        fromSnapshotId,
        toSnapshotId,
        available: false,
        reason: 'legacy-snapshot-without-manifest',
        changes: [],
      };
    }
    const beforeByPath = new Map(before.map(file => [file.path, file]));
    const afterByPath = new Map(after.map(file => [file.path, file]));
    const paths = [...new Set([...beforeByPath.keys(), ...afterByPath.keys()])].sort();
    const changes: CodeStateFileChange[] = [];
    for (const path of paths) {
      const oldFile = beforeByPath.get(path);
      const newFile = afterByPath.get(path);
      if (!oldFile && newFile) {
        changes.push({ path, kind: 'added', afterHash: newFile.contentHash });
      } else if (oldFile && !newFile) {
        changes.push({ path, kind: 'removed', beforeHash: oldFile.contentHash });
      } else if (oldFile && newFile && oldFile.contentHash !== newFile.contentHash) {
        changes.push({ path, kind: 'modified', beforeHash: oldFile.contentHash, afterHash: newFile.contentHash });
      }
    }
    return { projectId, fromSnapshotId, toSnapshotId, available: true, changes };
  }

  impactSlice(projectId: string, changedPaths: string[], maxRelations = 24): CodeGraphImpactSlice {
    const safeLimit = Number.isFinite(maxRelations) ? Math.max(1, Math.min(100, Math.floor(maxRelations))) : 24;
    const normalizedPaths = [...new Set(changedPaths.map(normalizeCodePath).filter(Boolean))].sort();
    const files = this.listFiles(projectId);
    const fileById = new Map(files.map(file => [file.id, file.path]));
    const fileIdBySymbolId = new Map(this.listSymbols(projectId).map(symbol => [symbol.id, symbol.fileId]));
    const changedIds = new Set(files.filter(file => normalizedPaths.includes(file.path)).map(file => file.id));
    const direct = new Set<string>();
    let relationCount = 0;
    let truncated = false;
    for (const edge of this.listEdges(projectId)) {
      const endpoints = [
        edge.fromFileId,
        edge.toFileId,
        edge.fromSymbolId ? fileIdBySymbolId.get(edge.fromSymbolId) : undefined,
        edge.toSymbolId ? fileIdBySymbolId.get(edge.toSymbolId) : undefined,
      ].filter((id): id is string => Boolean(id));
      if (!endpoints.some(id => changedIds.has(id))) continue;
      const relatedPaths = endpoints
        .filter(id => !changedIds.has(id))
        .map(id => fileById.get(id))
        .filter((path): path is string => Boolean(path));
      if (relatedPaths.length === 0) continue;
      if (relationCount >= safeLimit) {
        truncated = true;
        break;
      }
      relationCount += 1;
      for (const path of relatedPaths) direct.add(path);
    }
    const snapshot = this.latestSnapshot(projectId);
    return {
      projectId,
      ...(snapshot ? { snapshotId: snapshot.id } : {}),
      changedPaths: normalizedPaths,
      directlyConnectedPaths: [...direct].sort(),
      relationCount,
      truncated,
      provider: snapshot?.provider ?? 'lite',
    };
  }

  /**
   * Record a completed scan and mark all current structural facts with its
   * epoch. The snapshot is written only after refresh reconciliation succeeds,
   * so an interrupted scan cannot be advertised as complete.
   */
  recordCodeStateSnapshot(input: CodeStateSnapshotInput): CodeStateSnapshot {
    const id = randomUUID();
    let snapshot: CodeStateSnapshot | undefined;
    let compactNeeded = false;
    const tx = this.db.transaction(() => {
      const previous = this.db.prepare(
        'SELECT id, sourceEpoch FROM code_state_snapshots WHERE projectId = ? ORDER BY sourceEpoch DESC LIMIT 1',
      ).get(input.projectId);
      const sourceEpoch = Number(previous?.sourceEpoch ?? 0) + 1;
      const previousSnapshotId = previous?.id as string | undefined;
      this.db.prepare(
        'INSERT INTO code_state_snapshots (id, projectId, provider, baseRevision, worktreeFingerprint, worktreeState, changedPathCount, indexedAt, sourceEpoch, completenessJson, previousSnapshotId) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        id,
        input.projectId,
        input.provider,
        input.baseRevision ?? null,
        input.worktreeFingerprint,
        input.worktreeState,
        input.changedPathCount,
        input.indexedAt,
        sourceEpoch,
        JSON.stringify(input.completeness),
        previousSnapshotId ?? null,
      );
      this.db.prepare(
        'UPDATE code_files SET snapshotId = ?, sourceEpoch = ?, gitCommit = COALESCE(?, gitCommit) WHERE projectId = ?',
      ).run(id, sourceEpoch, input.baseRevision ?? null, input.projectId);
      this.db.prepare(
        "UPDATE observation_code_refs SET snapshotId = ? WHERE projectId = ? AND status = 'current'",
      ).run(id, input.projectId);
      const snapshotFileRows = this.db.prepare(`
        SELECT id, projectId, path, contentHash FROM code_files WHERE projectId = ? ORDER BY path
      `).all(input.projectId) as Array<{ id: string; projectId: string; path: string; contentHash: string }>;
      const insertSnapshotFile = this.db.prepare(`
        INSERT INTO code_state_snapshot_files (snapshotId, projectId, fileId, path, contentHash)
        VALUES (?, ?, ?, ?, ?)
      `);
      for (const file of snapshotFileRows) {
        insertSnapshotFile.run(id, file.projectId, file.id, file.path, file.contentHash);
      }
      // Codegraph facts are derived and the readers already ignore stale
      // symbols. Retain the latest two manifests, then remove dead symbols
      // and edges so repeated refreshes cannot grow the canonical SQLite file.
      const staleSymbolIds = this.db.prepare(
        'SELECT id FROM code_symbols WHERE projectId = ? AND stale = 1',
      ).all(input.projectId).map((row: { id: string }) => row.id);
      const DELETE_BATCH_SIZE = 400;
      if (staleSymbolIds.length > 0) {
        for (let offset = 0; offset < staleSymbolIds.length; offset += DELETE_BATCH_SIZE) {
          const chunk = staleSymbolIds.slice(offset, offset + DELETE_BATCH_SIZE);
          const placeholders = chunk.map(() => '?').join(', ');
          for (const endpoint of ['fromSymbolId', 'toSymbolId']) {
            this.db.prepare(
              `DELETE FROM code_edges WHERE projectId = ? AND ${endpoint} IN (${placeholders})`,
            ).run(input.projectId, ...chunk);
          }
        }
        this.db.prepare('DELETE FROM code_symbols WHERE projectId = ? AND stale = 1').run(input.projectId);
        compactNeeded = true;
      }
      const oldSnapshots = this.db.prepare(
        'SELECT id FROM code_state_snapshots WHERE projectId = ? ORDER BY sourceEpoch DESC LIMIT -1 OFFSET 2',
      ).all(input.projectId).map((row: { id: string }) => row.id);
      if (oldSnapshots.length > 0) {
        for (let offset = 0; offset < oldSnapshots.length; offset += DELETE_BATCH_SIZE) {
          const chunk = oldSnapshots.slice(offset, offset + DELETE_BATCH_SIZE);
          const placeholders = chunk.map(() => '?').join(', ');
          this.db.prepare(`DELETE FROM code_state_snapshot_files WHERE snapshotId IN (${placeholders})`).run(...chunk);
          this.db.prepare(`DELETE FROM code_state_snapshots WHERE id IN (${placeholders})`).run(...chunk);
        }
        compactNeeded = true;
      }
      snapshot = {
        ...input,
        id,
        sourceEpoch,
        ...(previousSnapshotId ? { previousSnapshotId } : {}),
      };
    });
    retrySqliteBusySync(() => tx(), 'CodeGraphStore recordCodeStateSnapshot');
    // Avoid blocking the shared canonical memorix.db with a synchronous VACUUM
    // on every snapshot refresh; run a non-blocking PASSIVE checkpoint here and
    // leave full VACUUM to explicit compactStorage() / maintenance sweeps.
    if (compactNeeded) {
      try { this.db.pragma('wal_checkpoint(PASSIVE)'); } catch { /* best effort */ }
    }
    return snapshot!;
  }

  /**
   * Reclaim WAL/free pages after a derived codegraph sweep. VACUUM rewrites the
   * whole database and blocks writers, so it only runs when a quarter is free;
   * SQLite reuses smaller amounts of free pages by itself.
   */
  compactStorage(): void {
    try { this.db.pragma('wal_checkpoint(TRUNCATE)'); } catch { /* best effort */ }
    try {
      const freePages = Number(this.db.pragma('freelist_count', { simple: true }));
      const pages = Number(this.db.pragma('page_count', { simple: true }));
      if (freePages * 4 >= pages) this.db.exec('VACUUM');
    } catch { /* another reader may be active */ }
  }

  status(projectId: string): CodeGraphStatus {
    const files = this.db.prepare(`SELECT COUNT(*) AS count FROM code_files WHERE projectId = ?`).get(projectId).count;
    const symbols = this.db.prepare(`SELECT COUNT(*) AS count FROM code_symbols WHERE projectId = ? AND stale = 0`).get(projectId).count;
    const staleSymbols = this.db.prepare(`SELECT COUNT(*) AS count FROM code_symbols WHERE projectId = ? AND stale = 1`).get(projectId).count;
    const edges = this.db.prepare(`SELECT COUNT(*) AS count FROM code_edges WHERE projectId = ?`).get(projectId).count;
    const refs = this.db.prepare(`SELECT COUNT(*) AS count FROM observation_code_refs WHERE projectId = ?`).get(projectId).count;
    const semanticSymbols = this.db.prepare(`SELECT COUNT(*) AS count FROM code_symbols WHERE projectId = ? AND stale = 0 AND source = 'typescript-compiler'`).get(projectId).count;
    const semanticEdges = this.db.prepare(`SELECT COUNT(*) AS count FROM code_edges WHERE projectId = ? AND source = 'typescript-compiler'`).get(projectId).count;
    const parserErrors = this.db.prepare(`SELECT COUNT(*) AS count FROM code_files WHERE projectId = ? AND parserError IS NOT NULL`).get(projectId).count;
    const latest = this.db.prepare(`SELECT MAX(indexedAt) AS indexedAt FROM code_files WHERE projectId = ?`).get(projectId);
    const latestSnapshot = this.latestSnapshot(projectId);
    const snapshots = this.db.prepare(`SELECT COUNT(*) AS count FROM code_state_snapshots WHERE projectId = ?`).get(projectId).count;
    const snapshotFiles = this.db.prepare(`SELECT COUNT(*) AS count FROM code_state_snapshot_files WHERE projectId = ?`).get(projectId).count;
    return {
      provider: 'lite',
      files,
      symbols,
      edges,
      refs,
      semanticSymbols,
      semanticEdges,
      parserErrors,
      staleSymbols,
      snapshots,
      snapshotFiles,
      ...(latest?.indexedAt ? { indexedAt: latest.indexedAt } : {}),
      ...(latestSnapshot ? { latestSnapshot } : {}),
    };
  }
}
