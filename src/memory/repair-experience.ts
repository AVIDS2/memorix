import { createHash } from 'node:crypto';
import { z } from 'zod/v4';
import { containsCredential } from './secret-filter.js';
import { unsafe } from './prompt-privacy.js';
import { MemoryFeedbackStore } from './feedback.js';
import { getDatabase } from '../store/sqlite-db.js';

const label = z.string().trim().min(1).max(180);
const run = z.object({
  id: label, suite: label, passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(), exit: z.number().int(),
}).strict();
const receipt = z.object({
  title: label, symbol: label, lesson: z.string().trim().min(1).max(380),
  before: run, after: run,
}).strict();

/** The host attests to the runs. Never import a transcript or execute a supplied command. */
export function formRepairExperience(input: unknown) {
  const parsed = receipt.safeParse(input);
  if (!parsed.success) throw new Error('Expected title, symbol, lesson and two test receipts (before, after).');
  const { before, after, title, symbol, lesson } = parsed.data;
  if (before.id === after.id || before.suite !== after.suite || before.exit !== 1 || !before.failed ||
    after.exit !== 0 || after.failed || after.passed < before.passed + before.failed) {
    throw new Error('Require distinct failing and passing runs of the same suite without lost tests.');
  }
  for (const field of [before.id, after.id, before.suite, title, symbol, lesson]) {
    if (containsCredential(field) || unsafe.test(field) || /[\r\n\0]/.test(field)) throw new Error('Use short, single-line, credential-free summaries.');
  }
  const digest = createHash('sha256').update(JSON.stringify([before.id, after.id, before.suite])).digest('hex');
  return {
    title, entityName: symbol, topicKey: 'repair/' + digest,
    narrative: symbol + ' — ' + lesson + ' Check: ' + after.suite + ' (' + before.failed + ' failed → ' + after.passed + ' passed).',
    facts: ['Failed run: ' + before.id, 'Passing run: ' + after.id], concepts: [symbol, 'suite:' + after.suite],
    sourceRef: after.id,
  };
}

const generic = new Set(['test', 'tests', 'case', 'cases', 'error', 'errors', 'invalid', 'value', 'values',
  'check', 'should', 'with', 'without', 'from', 'when', 'after', 'before', 'default', 'empty', 'returns',
  'argument', 'keyword', 'option', 'handling', 'support', 'multiple', 'raises', 'exception']);
function terms(name: string) {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/)
    .filter(t => t.length >= 3 && !generic.has(t));
}

// The file is a boundary. Match the operation or a combination of subject
// and behavior, never the traceback body.
function failureRank(symbol: string, title: string, nodes: string[]) {
  const subject = terms(symbol);
  const names = new Set([...subject, ...terms(title)]);
  let rank = 0;
  for (const node of nodes) {
    // pytest functions may spell a class name as one lower-case token.
    if (subject.length && node.toLowerCase().split(/[^a-z0-9]+/).includes(symbol.toLowerCase())) return 2;
    const words = new Set(terms(node));
    if (subject.length && subject.every(t => words.has(t))) return 2;
    const shared = [...words].filter(t => names.has(t));
    if (shared.length >= 2 || shared.some(t => t.length >= 6)) rank = 1;
  }
  return rank;
}

/** Local, exact suite lookup. No test output, project source or paths go to an embedding service. */
export async function openRepairLead(dataDir: string, projectId: string, root: string, suite: string, nodes: string[] = []) {
  if (!suite || suite.length > 180) return;
  const feedback = new MemoryFeedbackStore();
  await feedback.init(dataDir);
  const select = getDatabase(dataDir).prepare(`
    SELECT s.candidate_id AS id FROM memory_feedback_states s INDEXED BY idx_transfer_support
    CROSS JOIN observations o ON o.id=s.candidate_id AND o.projectId=s.project_id
    WHERE s.project_id=? AND s.candidate_kind='observation' AND s.verified_hash IS NOT NULL
      AND s.last_check_id IS NOT NULL AND s.recall_hold IS NULL
      AND o.topicKey LIKE 'repair/%' AND o.status='active' AND o.supersededBy IS NULL
      AND COALESCE(o.visibility,'project')='project'
      AND CASE WHEN json_valid(o.concepts) THEN json_extract(o.concepts,'$[1]')=? END
    LIMIT 17`);
  return () => {
    const rows: { id: string }[] = select.all(projectId, 'suite:' + suite);
    if (rows.length > 16 || (!nodes.length && rows.length !== 1)) return;
    const candidates = rows.flatMap(r => {
      const row = feedback.currentProjectObservation(projectId, r.id, root);
      if (!row) return [];
      const rank = nodes.length ? failureRank(row.entityName, row.title, nodes) : 1;
      return rank ? [{ row, rank }] : [];
    }).sort((a, b) => b.rank - a.rank);
    if (!candidates.length || candidates[0].rank === candidates[1]?.rank) return;
    const { row } = candidates[0];
    const text = JSON.stringify({ title: row.title, note: row.narrative });
    if (text.length > 960 || containsCredential(text) || unsafe.test(text)) return;
    return { ref: 'obs:' + row.id + '@' + projectId, text };
  };
}
