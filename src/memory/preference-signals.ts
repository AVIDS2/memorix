import { createHash } from 'node:crypto';
import type { Observation } from '../types.js';
import { blockedText, companionPrefix, type CompanionTurn } from './companion-capture.js';

export const signalPrefix = companionPrefix + 'signal/';
type Style = 'brief' | 'detailed' | 'table' | 'bullets';
type Aspect = 'length' | 'layout';
export interface StyleHint {
  aspect: Aspect;
  value: Style;
  basis: 'explicit' | 'inferred' | 'temporary';
  sourceIds: number[];
}

const styles: Record<Style, Aspect> = {
  brief: 'length', detailed: 'length', table: 'layout', bullets: 'layout',
};

// Whole, unambiguous formatting requests only. Store the choice, never the request text.
function style(text: string): Style | undefined {
  const value = text.trim().replace(/^(?:please |请|麻烦)/iu, '').replace(/[.!。！]$/u, '').trim();
  if (/^(?:shorter|keep it short|be (?:brief|concise)|make (?:it|this) shorter|简短一点|简短点|再短一点|说短点|精简一下)$/iu.test(value)) return 'brief';
  if (/^(?:more detail|go into detail|expand on (?:it|this)|explain in detail|详细一点|详细点|展开讲讲|展开说说)$/iu.test(value)) return 'detailed';
  if (/^(?:use a table|put (?:it|this) in a table|answer in a table|用表格|整理成表格|改成表格)$/iu.test(value)) return 'table';
  if (/^(?:use bullet points|use bullets|answer in bullet points|分点列出|用列表|改成列表)$/iu.test(value)) return 'bullets';
  return undefined;
}

// A narrowly phrased instruction can override remembered hints for one answer.
// Keep the request out of storage: callers can pass it to preferences(), while
// captureCandidate already rejects these temporary phrases.
function temporaryStyle(text: string): Style | undefined {
  if (!text || blockedText(text)) return undefined;
  const english = text.trim().match(/^(?:for (?:this|the next) (?:answer|response)|just for this (?:answer|response)|this time)[,，:：\s]+(.+)$/iu)?.[1];
  if (english) return style(english);
  const chinese = text.trim().match(/^(?:这次回答|这条回答|这次|本次)[，,：:\s]*(?:请|先|暂时)?\s*(.+)$/u)?.[1];
  return chinese ? style(chinese) : undefined;
}

export function choiceCandidate(turn: CompanionTurn, projectId: string) {
  if (turn.role !== 'user' || turn.private || turn.topic !== undefined || !turn.sessionId
      || !turn.sessionId.trim() || turn.sessionId.length > 256 || turn.text.length > 96 || blockedText(turn.text)) return;
  const value = style(turn.text);
  if (!value) return;
  const hash = createHash('sha256').update(JSON.stringify([projectId, turn.sessionId])).digest('hex');
  return {
    text: value, durable: false, corrected: false,
    topicKey: signalPrefix + styles[value] + '/' + hash,
  };
}

export function styleHints(rows: readonly Observation[], currentRequest = ''): StyleHint[] {
  const hints: StyleHint[] = [];
  const temporary = temporaryStyle(currentRequest);
  if (temporary) {
    hints.push({ aspect: styles[temporary], value: temporary, basis: 'temporary', sourceIds: [] });
  }
  // Suppression can be broader than capture. Never learn a preference from a partial match.
  const overrides = new Set<Aspect>();
  if (/\b(?:tables?|bullet(?:s| points?)?|lists?|paragraphs?|prose)\b|表格|列表|分点|分条|段落/iu.test(currentRequest)) overrides.add('layout');
  if (/\b(?:short(?:er)?|brief(?:ly)?|concise(?:ly)?|long(?:er)?|detail(?:s|ed)?|expand)\b|简短|精简|短点|短一点|详细|展开|简洁/iu.test(currentRequest)) overrides.add('length');
  for (const aspect of ['length', 'layout'] as const) {
    if ((temporary && styles[temporary] === aspect) || overrides.has(aspect)) continue;
    const explicit = rows.filter(r => !r.topicKey?.startsWith(signalPrefix)).flatMap(row => {
      const match = row.narrative.match(/^(I (?:prefer|like|dislike|no longer like|don't like) |我(?:喜欢|更喜欢|偏好|不喜欢|不再喜欢))(.+)$/iu);
      if (!match) return [];
      const negative = /dislike|no longer|don't|不/iu.test(match[1]);
      const label = match[2].replace(/[.。!！]$/u, '').trim();
      const value: Style | undefined =
        /^(?:(?:short|brief|concise) (?:answers|replies)|简短的?回答)$/iu.test(label) ? 'brief'
        : /^(?:detailed (?:answers|replies)|详细的?回答)$/iu.test(label) ? 'detailed'
        : /^(?:tables|表格)$/iu.test(label) ? 'table'
        : /^(?:bullet points|列表)$/iu.test(label) ? 'bullets' : undefined;
      return value && styles[value] === aspect ? [{ value, id: row.id, negative }] : [];
    });
    const veto = new Set(explicit.filter(r => r.negative).map(r => r.value));
    const positive = explicit.filter(r => !r.negative);
    if (positive.length) {
      if (!veto.has(positive[0].value) && positive.every(r => r.value === positive[0].value)) {
        hints.push({ aspect, value: positive[0].value, basis: 'explicit', sourceIds: positive.map(r => r.id) });
      }
      continue;
    }
    const signals = rows.filter(row => row.topicKey?.startsWith(signalPrefix + aspect + '/')
      && Object.hasOwn(styles, row.narrative) && styles[row.narrative as Style] === aspect)
      .sort((a, b) => Date.parse(b.validFrom ?? b.createdAt) - Date.parse(a.validFrom ?? a.createdAt) || b.id - a.id);
    const [first, second] = signals;
    if (!second || first.topicKey === second.topicKey || first.narrative !== second.narrative
      || veto.has(first.narrative as Style)) continue;
    hints.push({ aspect, value: first.narrative as Style, basis: 'inferred', sourceIds: [first.id, second.id] });
  }
  return hints;
}
