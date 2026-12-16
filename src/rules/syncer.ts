/**
 * Rules Syncer
 *
 * Core sync engine for cross-agent rule synchronization.
 * Scans project for rule files from all supported agents,
 * deduplicates by content hash, detects conflicts, and
 * generates output in any target agent format.
 *
 * This is the ~15% original logic in Memorix — dedup and
 * conflict detection are not found in any existing tool.
 */

import { promises as fs, type Dirent, type Stats } from 'node:fs';
import path from 'node:path';
import type { UnifiedRule, RuleSource, RuleFormatAdapter } from '../types.js';
import { CursorAdapter } from './adapters/cursor.js';
import { ClaudeCodeAdapter } from './adapters/claude-code.js';
import { CodexAdapter } from './adapters/codex.js';
import { WindsurfAdapter } from './adapters/windsurf.js';
import { AntigravityAdapter } from './adapters/antigravity.js';
import { GeminiCLIAdapter } from './adapters/gemini-cli.js';
import { CopilotAdapter } from './adapters/copilot.js';
import { KiroAdapter } from './adapters/kiro.js';
import { TraeAdapter } from './adapters/trae.js';

/** A detected conflict between two rules */
export interface RuleConflict {
  ruleA: UnifiedRule;
  ruleB: UnifiedRule;
  reason: string;
}

/** Sync status report */
export interface SyncStatus {
  totalRules: number;
  uniqueRules: number;
  sources: RuleSource[];
  conflicts: RuleConflict[];
}

/** File scan patterns for each adapter */
interface ScanEntry {
  adapter: RuleFormatAdapter;
  patterns: string[];
}

/** Match a single path segment against a wildcard pattern supporting `*` and `?`. */
function matchesSegmentGlob(name: string, pattern: string): boolean {
  if (!pattern.includes('*') && !pattern.includes('?')) {
    return name === pattern;
  }

  let nameIndex = 0;
  let patternIndex = 0;
  let starIndex = -1;
  let matchIndex = 0;

  while (nameIndex < name.length) {
    if (
      patternIndex < pattern.length
      && (pattern[patternIndex] === '?' || pattern[patternIndex] === name[nameIndex])
    ) {
      nameIndex++;
      patternIndex++;
    } else if (patternIndex < pattern.length && pattern[patternIndex] === '*') {
      starIndex = patternIndex;
      matchIndex = nameIndex;
      patternIndex++;
    } else if (starIndex !== -1) {
      patternIndex = starIndex + 1;
      matchIndex++;
      nameIndex = matchIndex;
    } else {
      return false;
    }
  }

  while (patternIndex < pattern.length && pattern[patternIndex] === '*') {
    patternIndex++;
  }
  return patternIndex === pattern.length;
}

export class RulesSyncer {
  private readonly projectRoot: string;
  private readonly adapters: Map<RuleSource, RuleFormatAdapter>;

  constructor(projectRoot: string) {
    this.projectRoot = projectRoot;
    this.adapters = new Map();

    const all: RuleFormatAdapter[] = [
      new CursorAdapter(),
      new ClaudeCodeAdapter(),
      new CodexAdapter(),
      new WindsurfAdapter(),
      new AntigravityAdapter(),
      new GeminiCLIAdapter(),
      new CopilotAdapter(),
      new KiroAdapter(),
      new TraeAdapter(),
    ];
    for (const a of all) {
      this.adapters.set(a.source, a);
    }
  }

  /** Scan the project root for all known rule files and parse them */
  async scanRules(): Promise<UnifiedRule[]> {
    const rules: UnifiedRule[] = [];

    const scanEntries = this.buildScanEntries();

    for (const entry of scanEntries) {
      const seenFiles = new Set<string>();
      for (const pattern of entry.patterns) {
        const found = await this.findFiles(pattern);
        for (const filePath of found) {
          const normalizedKey = path.resolve(filePath);
          if (seenFiles.has(normalizedKey)) continue;
          seenFiles.add(normalizedKey);
          try {
            const content = await fs.readFile(filePath, 'utf-8');
            const relativePath = path.relative(this.projectRoot, filePath).replace(/\\/g, '/');
            const parsed = entry.adapter.parse(relativePath, content);
            rules.push(...parsed);
          } catch {
            // Skip unreadable files
          }
        }
      }
    }

    return rules;
  }

  /** Remove duplicate rules by content hash, keeping highest priority */
  deduplicateRules(rules: UnifiedRule[]): UnifiedRule[] {
    const byHash = new Map<string, UnifiedRule>();

    for (const rule of rules) {
      const existing = byHash.get(rule.hash);
      if (!existing || rule.priority > existing.priority) {
        byHash.set(rule.hash, rule);
      }
    }

    return Array.from(byHash.values());
  }

  /** Detect conflicts: rules with overlapping paths but different content */
  detectConflicts(rules: UnifiedRule[]): RuleConflict[] {
    const conflicts: RuleConflict[] = [];

    for (let i = 0; i < rules.length; i++) {
      for (let j = i + 1; j < rules.length; j++) {
        const a = rules[i];
        const b = rules[j];

        // Only compare rules from different sources
        if (a.source === b.source) continue;
        // Only compare if both have overlapping paths
        if (a.scope === 'path-specific' && b.scope === 'path-specific') {
          if (this.pathsOverlap(a.paths || [], b.paths || [])) {
            conflicts.push({
              ruleA: a,
              ruleB: b,
              reason: `Overlapping paths: ${a.source} vs ${b.source}`,
            });
          }
        }
      }
    }

    return conflicts;
  }

  /** Generate rule files for a target agent format */
  generateForTarget(
    rules: UnifiedRule[],
    target: RuleSource,
  ): { filePath: string; content: string }[] {
    const adapter = this.adapters.get(target);
    if (!adapter) {
      throw new Error(`No adapter for target: ${target}`);
    }
    return adapter.generate(rules);
  }

  /** Get a full sync status report */
  async syncStatus(): Promise<SyncStatus> {
    const rules = await this.scanRules();
    const deduped = this.deduplicateRules(rules);
    const conflicts = this.detectConflicts(deduped);
    const sources = [...new Set(rules.map(r => r.source))];

    return {
      totalRules: rules.length,
      uniqueRules: deduped.length,
      sources,
      conflicts,
    };
  }

  /** Build scan entries mapping adapters to their relative file search patterns */
  private buildScanEntries(): ScanEntry[] {
    const entries: ScanEntry[] = [];

    for (const adapter of this.adapters.values()) {
      entries.push({ adapter, patterns: adapter.filePatterns });
    }

    return entries;
  }

  /** Find files matching a project-relative pattern, including wildcard directory segments */
  private async findFiles(relativePattern: string): Promise<string[]> {
    const segments = relativePattern.split(/[\\/]+/).filter(Boolean);
    if (segments.length === 0) return [];
    return this.walkSegments(this.projectRoot, segments, 0);
  }

  private async walkSegments(
    currentDir: string,
    segments: string[],
    index: number,
  ): Promise<string[]> {
    const segment = segments[index];
    const isLast = index === segments.length - 1;
    const isWildcard = segment.includes('*') || segment.includes('?');

    if (!isWildcard) {
      const nextPath = path.join(currentDir, segment);
      let stat: Stats;
      try {
        stat = await fs.stat(nextPath);
      } catch {
        return [];
      }
      if (isLast) {
        return stat.isFile() ? [nextPath] : [];
      }
      if (!stat.isDirectory()) return [];
      return this.walkSegments(nextPath, segments, index + 1);
    }

    let entries: Dirent[];
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch {
      return [];
    }

    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const matches: string[] = [];

    for (const entry of entries) {
      if (!matchesSegmentGlob(entry.name, segment)) continue;
      const nextPath = path.join(currentDir, entry.name);

      if (isLast) {
        if (await this.isMatchingFile(entry, nextPath)) {
          matches.push(nextPath);
        }
        continue;
      }

      if (await this.isMatchingDirectory(entry, nextPath)) {
        matches.push(...await this.walkSegments(nextPath, segments, index + 1));
      }
    }

    return matches;
  }

  private async isMatchingFile(entry: Dirent, fullPath: string): Promise<boolean> {
    if (entry.isFile()) return true;
    if (!entry.isSymbolicLink()) return false;
    try {
      return (await fs.stat(fullPath)).isFile();
    } catch {
      return false;
    }
  }

  private async isMatchingDirectory(entry: Dirent, fullPath: string): Promise<boolean> {
    if (entry.isDirectory()) return true;
    if (!entry.isSymbolicLink()) return false;
    try {
      return (await fs.stat(fullPath)).isDirectory();
    } catch {
      return false;
    }
  }

  /** Check if two sets of glob paths overlap (simplified: exact match) */
  private pathsOverlap(a: string[], b: string[]): boolean {
    for (const pa of a) {
      for (const pb of b) {
        if (pa === pb) return true;
      }
    }
    return false;
  }
}
