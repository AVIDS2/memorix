import { createHash } from 'node:crypto';
import { containsCredential } from './secret-filter.js';
import { routineFact, routineWithdrawal, skipEveryday, temporaryStatement } from './companion-routines.js';

export interface CompanionTurn {
  role: 'user' | 'assistant' | 'tool' | 'system';
  text: string;
  /** Stable non-secret attribute chosen by the host, never by tool output. */
  topic?: string;
  private?: boolean;
  observedAt?: number;
  /** Opaque session identifier from the authenticated host. Only used for opt-in style hints. */
  sessionId?: string;
}

export const companionPrefix = 'companion/v1/';
const optOut = /不要记|别记|不用记|不要存|别存|不保存|不要保存|忘掉|忘记|别保存|不记录|不要记录|(?:do not|don['’]t|never)\s+(?:save|store|remember|record|retain|log)|\bforget\b|off the record/iu;
const sensitive = /密码|验证码|密钥|身份证|银行卡|口令|\b(?:passw(?:or)?d|api[ _-]?key|secret|token|pin|otp|ssn|private key)\b/iu;
const preference = /^(?:我(?:喜欢|偏好|习惯|通常|更喜欢|不喜欢|不再喜欢|不吃|不喝|一直用|一般用)|I (?:prefer|like|dislike|no longer like|usually|always|never|don't like|don't eat|don't drink)\b)/iu;
const explicit = /^(?:请?(?:帮我)?记住|请?记一下|(?:please )?remember\b)[，,:：\s]*/iu;
const correction = /^(?:更正(?:一下)?|纠正(?:一下)?|说错了|actually|correction|to correct that)[，,:：\s]+/iu;
const temporary = /今天|明天|这周|这次|本次|暂时|临时用|假如|如果|比如|\b(?:today|tomorrow|this (?:week|time)|temporarily|for now|if|suppose|for example)\b/iu;

// Closed set of single-valued attributes. Do not infer arbitrary identity or health data.
const attributes: [string, RegExp][] = [
  ['timezone', /^(?:我的?时区(?:是|改为|改成)|my (?:time zone|timezone) is (?:now )?)\s*[^,，。?!？！\n]{1,64}[。.！!]?$/iu],
  ['language', /^(?:我的(?:首选|默认)语言(?:是|改为|改成)|my (?:preferred|default) language is (?:now )?)\s*[\p{L} -]{1,40}[。.！!]?$/iu],
  ['units', /^(?:我(?:习惯用|使用|改用)(?:公制|英制)(?:单位)?|I (?:use|prefer) (?:metric|imperial)(?: units)?)[。.！!]?$/iu],
];

export function blockedText(text: string) {
  return !text.trim() || sensitive.test(text) || optOut.test(text) || containsCredential(text);
}

// A direct first-person question can use the same owner-scoped key in either
// language, without sending the rest of the notebook to an embedding provider.
export function personalAttributeQuery(query: string) {
  const text = query.normalize('NFKC').trim().replace(/[?!.。]+$/u, '').trim();
  const field =
    /^(?:我的?时区(?:是什么|是哪个|呢)?|我(?:用|在)(?:的?是)?(?:哪个|什么)时区|what(?: is|'s) my time ?zone|which time ?zone am i in)$/iu.test(text) ? 'timezone'
    : /^(?:我的(?:默认|首选)语言(?:是什么|呢)?|what(?: is|'s) my (?:preferred|default) language|what language do i prefer)$/iu.test(text) ? 'language'
    : /^(?:我的单位偏好(?:是什么|呢)?|我(?:习惯)?用(?:的?是)?(?:什么|哪种)单位制?|我用公制还是英制|what(?: is|'s) my unit preference|(?:what|which) units do i (?:use|prefer)|do i use metric or imperial)$/iu.test(text) ? 'units'
    : undefined;
  return field && companionPrefix + 'attribute/' + field;
}

/** Deliberately no fuzzy target search, bulk command, host topic or replay. */
export function withdrawalKey(turn: CompanionTurn, everyday = false): string | undefined {
  if (turn.private || turn.role !== 'user' || turn.observedAt !== undefined || turn.topic !== undefined) return;
  const target = turn.text.trim().match(/^(?:(?:please )?forget my (time ?zone|preferred language|default language|unit preference)|请?忘(?:记|掉)我的(时区|首选语言|默认语言|单位偏好))[.。!！]?$/iu);
  // "Forget my unit preference" also parses as a routine for a subject
  // named "unit". The exact built-in attribute must take precedence.
  if (!target) {
    const key = everyday && routineWithdrawal(turn.text);
    return key ? companionPrefix + key : undefined;
  }
  const name = target[1] ?? target[2];
  const field = /zone|时区/iu.test(name) ? 'timezone' : /language|语言/iu.test(name) ? 'language' : 'units';
  return companionPrefix + 'attribute/' + field;
}

function keyFor(text: string, topic: string | undefined, attr: string | undefined) {
  if (topic !== undefined) {
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(topic) || containsCredential(topic)) {
      throw new Error('Use a stable, non-secret attribute name');
    }
    return companionPrefix + 'field/' + topic;
  }
  if (attr) return companionPrefix + 'attribute/' + attr;
  const object = text.match(/^(?:我(?:不再|不)?喜欢\s*|I (?:like|dislike|no longer like|don't like)\s+)([^,，。.!！?？\r\n]{1,80})[。.!！]?$/iu)?.[1]?.trim();
  const identity = object ? 'like/' + object : 'literal/' + text;
  return companionPrefix + 'item/' + createHash('sha256').update(identity).digest('hex');
}

export function captureCandidate(turn: CompanionTurn, everyday = false) {
  if (turn.role !== 'user' || turn.private || turn.text.length > 2048) return;
  const raw = turn.text.trim();
  if (blockedText(raw) || /[?？]$/u.test(raw)) return;
  const durable = explicit.test(raw);
  const body = raw.replace(explicit, '');
  const corrected = correction.test(body);
  const text = body.replace(correction, '').trim();
  if (!text || (durable && /^(?:when|what|how|where|why|if)\b/iu.test(text))) return;
  const attr = attributes.find(([, pattern]) => pattern.test(text))?.[0];
  if (everyday) {
    if (skipEveryday(text)) return;
    const routine = !attr && turn.topic === undefined && routineFact(text);
    if (routine) return { text, durable, corrected: corrected || routine.changed, topicKey: companionPrefix + routine.key };
    if (!durable && temporaryStatement(text)) return;
  }
  if (!durable && ((!attr && !preference.test(text)) || /[?？\r\n]|[.!。！]\s*\S/u.test(text) || temporary.test(text))) return;
  return { text, durable, corrected, topicKey: keyFor(text, turn.topic, attr) };
}
