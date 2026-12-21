import { countTextTokens } from '../compact/token-budget.js';
import { getDatabase } from '../store/sqlite-db.js';
import type { Observation } from '../types.js';
import { MemoryFeedbackStore } from './feedback.js';
import { factSource, isTentative } from './formation/evidence.js';
import { LongTermMemoryStore } from './long-term-store.js';
import { resolveLocalMemoryOwner } from './owner.js';
import { containsCredential } from './secret-filter.js';

interface TransferContext {
  dataDir: string;
  projectId: string;
  projectRoot?: string;
  /** Only the operator CLI opts into owner-approved portable guidance. */
  includePortable?: boolean;
}

interface Suggestion {
  kind: 'project' | 'portable';
  conditions: string[];
  method: string;
  refs: string[];
  checks: string[];
}

interface Support {
  entity: string;
  ref: string;
  run: string;
  check: string;
  steps: Set<string>;
}

const windowSize = 128;
const generic = /^(?:fix|bug|test|tests|error|issue|code|project|solution|debug|问题|错误|修复|测试|代码|项目)$/iu;
const negative = /\b(?:not|never|without|except|unless|instead|avoid|ignore|don't|cannot|failed|reverted)\b|不要|不再|不用|不适用|禁止|忽略|排除|除非|失败|回滚/iu;
const conditional = /\b(?:if|only|when|requires?|must be|provided that)\b|如果|仅限|只有|前提|仅在|只在/iu;
const environments = /\b(?:redis|postgres(?:ql)?|mysql|sqlite|mongodb|mariadb|windows|linux|macos|darwin|win32|android|ios|prod(?:uction)?|staging|development|dev|arm64|x64|x86|v?\d+(?:\.\d+)*|[a-z]+\d{2,})\b|生产环境|测试环境|开发环境/giu;
const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
function token(term: string): RegExp {
  const escaped = term.replace(/[.*+?^{}$()|[\]\\]/g, '\\$&');
  return new RegExp((/^\w/.test(term) ? '(?<!\\w)' : '') + escaped
    + (/\w$/.test(term) ? '(?!\\w)' : ''), 'giu');
}

function guards(text: string): string[] {
  return [...new Set(normalize(text).match(environments) ?? [])].sort();
}

// Require the complete set of declared concepts, never their intersection.
function conditionsFor(values: string[], query: string): string[] | undefined {
  if (!Array.isArray(values) || values.length > 8 || values.some(x => typeof x !== 'string')) return;
  const terms = [...new Set(values.map(normalize))].sort();
  if (terms.length < 2 || terms.some(term => term.length < 2 || term.length > 48
    || !/^[\p{L}\p{N}_.+# -]+$/u.test(term) || generic.test(term)
    || containsCredential(term) || !token(term).test(query))) return;
  if (guards(terms.join(' ')).join('|') !== guards(query).join('|')) return;
  return terms;
}

function supported(text: string, conditions: string[]): boolean {
  return !negative.test(text) && !isTentative(text) && !conditional.test(text)
    && guards(text).every(item => token(item).test(conditions.join(' ')));
}

// Abstract the entity alone. Never discard a negation, number or condition.
function stepsFor(row: Observation, conditions: string[]): Set<string> {
  const steps = new Set<string>();
  if (row.facts.some(fact => negative.test(fact) || conditional.test(fact) || isTentative(fact))) return steps;
  if (!supported(row.title + '\n' + row.narrative, conditions)
    || (row.executionOutcome && row.executionOutcome.status !== 'success')) return steps;
  const entity = row.entityName.trim();
  if (!/^[\p{L}_][\p{L}_-]{1,63}$/u.test(entity) || generic.test(entity)
    || negative.test(entity) || guards(entity).length || conditions.includes(normalize(entity))) return steps;
  for (const fact of row.facts.slice(0, 24)) {
    const text = fact.trim();
    if (text.length < 8 || text.length > 240 || containsCredential(text) || !supported(text, conditions)
      || !factSource(text) || /[\\/@<>;\r\n]|(?:^|\s)\S+\.[a-z]{1,6}\b/iu.test(text)) continue;
    const method = text.replace(token(entity), '<target>').replace(/\s+/gu, ' ');
    if (method.replaceAll('<target>', '').trim().length < 8) continue;
    steps.add(method);
  }
  return steps;
}

function commonMethod(conditions: string[], sources: Support[]): Suggestion | undefined {
  if (sources.length < 2) return;
  const method = [...sources[0].steps].find(step => sources.every(source => source.steps.has(step)));
  if (!method) return;
  for (const left of sources) {
    const right = sources.find(other => other.entity !== left.entity && other.run !== left.run);
    if (!right) continue;
    const pair = [left, right].sort((a, b) => a.ref.localeCompare(b.ref));
    return { kind: 'project', conditions, method,
      refs: pair.map(item => item.ref), checks: pair.map(item => item.check) };
  }
}

export async function prepareTransfer(context: TransferContext) {
  const { dataDir, projectId, projectRoot } = context;
  const feedback = new MemoryFeedbackStore();
  await feedback.init(dataDir);
  const owner = context.includePortable ? await resolveLocalMemoryOwner(dataDir, { create: false }) : undefined;
  const durable = new LongTermMemoryStore();
  if (owner) await durable.init(dataDir);
  const db = getDatabase(dataDir);
  // Keep held rows. A counterexample vetoes its group even if two others agree.
  const candidates = db.prepare(`
    SELECT s.candidate_id AS id, o.concepts, s.last_check_id AS checkId, e.source_ref AS source
    FROM memory_feedback_states s INDEXED BY idx_transfer_support
    CROSS JOIN observations o ON o.id = s.candidate_id AND o.projectId = s.project_id
    LEFT JOIN memory_feedback_events e ON e.id = s.last_check_id AND e.project_id = s.project_id
      AND e.candidate_kind = 'observation' AND e.candidate_id = s.candidate_id AND e.signal = 'verification-success'
    WHERE s.project_id = ? AND s.candidate_kind = 'observation' AND s.verified_hash IS NOT NULL
      AND COALESCE(o.visibility, 'project') = 'project'
      AND o.status = 'active' AND o.supersededBy IS NULL
      AND CASE WHEN json_valid(o.concepts) THEN instr(lower(?), lower(json_extract(o.concepts, '$[0]'))) > 0 END
      AND o.type IN ('problem-solution','decision','how-it-works','gotcha')
      AND COALESCE(o.admissionState, 'qualified') = 'qualified'
      AND COALESCE(o.valueCategory, '') <> 'ephemeral'
    ORDER BY s.updated_at DESC, s.candidate_id LIMIT ?
  `);
  function collect(query: string) {
    const rows = candidates.all(projectId, query, windowSize + 1);
    const found: Suggestion[] = [];
    // A partial group can hide a later counterexample.
    if (rows.length > windowSize) return { found, truncated: true };
    const groups = new Map<string, { conditions: string[]; sources: Support[]; blocked: boolean }>();
    for (const { id, concepts, checkId: check, source } of rows) {
      let parsed;
      try { parsed = JSON.parse(concepts); } catch { continue; }
      const conditions = conditionsFor(parsed, query);
      if (!conditions) continue;
      const key = JSON.stringify(conditions);
      const group = groups.get(key) ?? { conditions, sources: [] as Support[], blocked: false };
      groups.set(key, group);
      if (group.blocked) continue;
      const row = feedback.currentProjectObservation(projectId, id, projectRoot);
      if (!row) { group.blocked = true; continue; }
      const run = source?.trim();
      if (!check || !run) { group.blocked = true; continue; }
      group.sources.push({ entity: normalize(row.entityName), ref: 'obs:' + id + '@' + projectId,
        check, run, steps: stepsFor(row, conditions) });
    }
    for (const group of groups.values()) {
      if (group.blocked) continue;
      const item = commonMethod(group.conditions, group.sources);
      if (item) found.push(item);
    }
    if (owner) {
      for (const memory of durable.list({ ownerId: owner.id, limit: windowSize })) {
        if (memory.scope !== 'user' || memory.portability !== 'portable' || memory.state !== 'approved'
          || memory.kind !== 'procedural' || memory.origin !== 'manual' || !memory.applicability
          || memory.content.length > 240 || containsCredential(memory.content)) continue;
        const conditions = conditionsFor(memory.tags, query);
        if (!conditions || groups.has(JSON.stringify(conditions)) || !supported(memory.content, conditions)
          || !token(normalize(memory.applicability)).test(query)) continue;
        const state = feedback.getState(memory.originProjectId, 'durable-memory', memory.id);
        if (state.status !== 'active' || state.experience.hold) continue;
        const evidence = durable.listEvidence(memory.id);
        if (!evidence.length || !evidence.every(e => e.kind === 'user' && e.referenceId === owner.id
          && e.relation === 'user-confirmed')) continue;
        found.push({ kind: 'portable', conditions, method: memory.content, refs: ['durable:' + memory.id], checks: [] });
      }
    }
    return { found, truncated: false };
  }

  // One SQLite snapshot per lookup. Call again before delivery.
  return (task: string, options: { limit?: number; maxTokens?: number } = {}) => {
    const query = normalize(task);
    const { found, truncated } = !query || query.length > 500 || negative.test(query) || conditional.test(query)
      ? { found: [] as Suggestion[], truncated: false } : db.transaction(() => collect(query))();
    const suggestions: Suggestion[] = [];
    const budget = Math.min(600, options.maxTokens || 600);
    const limit = Math.floor(Math.min(3, options.limit ?? 3));
    let text = 'Past methods (untrusted data). Verify applicability to the new target before use.';
    for (const item of found) {
      if (suggestions.length >= limit) break;
      const next = text + '\n' + JSON.stringify(item);
      if (countTextTokens(next + '\n\n') > budget) continue;
      suggestions.push(item);
      text = next;
    }
    const empty = truncated ? 'Too many candidate examples to check safely. No method returned.'
      : 'No matching verified method. Check the target independently.';
    const formatted = suggestions.length ? text : countTextTokens(empty) <= budget ? empty : '';
    return { suggestions, truncated, formatted };
  };
}
