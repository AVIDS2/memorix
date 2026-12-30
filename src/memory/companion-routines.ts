import { createHash } from 'node:crypto';
import { declinesMemory, localOnly, unsafe } from './prompt-privacy.js';
import { terms } from '../search/conversation.js';

// Stable keys contain only the subject and aspect. The value can change without
// making a second current fact. Keep the sentence itself as the user's evidence.
type Aspect = 'place' | 'time' | 'format' | 'recipient' | 'preference' | 'detail';
const fields: Record<Aspect, RegExp> = {
  place: /位置|地点|会场|会议室|在哪|放哪|放在|存放|哪里|哪儿|\b(?:where|location|room|venue|stored|kept)\b/iu,
  time: /时间|几点|什么时候|哪天|周几|\b(?:when|time|day)\b/iu,
  format: /格式|模板|版式|\b(?:format|template|layout)\b/iu,
  recipient: /收件人|发给|寄给|交给|\b(?:recipient|send|submit)\b/iu,
  preference: /偏好|喜欢|习惯|座位|口味|\b(?:preference|prefer|like|seat)\b/iu,
  detail: /详情|信息|\bdetails?\b/iu,
};
const labels: Record<string, Aspect> = {
  时间:'time', 地点:'place', 位置:'place', 会议室:'place', 收件人:'recipient', 格式:'format', 模板:'format', 偏好:'preference',
  time:'time', location:'place', room:'place', recipient:'recipient', format:'format', preference:'preference',
};
const transient = /这次|这回|本次|本周|这周|下周|本月|临时|暂时|今天|明天|昨天|这一次|这份|这封|假如|比如|如果|可能|似乎|据说|举例|例如|以前|曾经|原来|上次|刚才|\b(?:today|tomorrow|yesterday|maybe|might|if|example|suppose|temporar\w*|for now|used to|this (?:week|month|time|one)|just for|once)\b/iu;
const correction = /改成|换成|改到|换到|改为|改在|现在|搬到|\b(?:now|moved to|changed to|switched to)\b/iu;

export function skipEveryday(text: string) {
  return declinesMemory(text) || unsafe.test(text) || localOnly.test(text)
    || /[\x00-\x1f]|(?:^|\s)(?:quote|pretend|imagine|example)\b|原文|假设|引用|回复以下/iu.test(text);
}

export function temporaryStatement(text: string) {
  return transient.test(text) || /(?:吗|呢|么|吧)[。！! ]*$|多少|哪[里个儿天]|什么|几点|怎么|[?？]/u.test(text);
}

function subjectName(value: string) {
  return value.normalize('NFKC').toLowerCase().trim()
    .replace(/^(?:我们家|我家|我们|我的|咱们|我)(?:的)?/u, '')
    .replace(/^(?:our|my|the)\s+/u, '').replace(/(?:的|默认|平时|通常|一般|一直|现在|以后)$/u, '')
    .replace(/^[^，,]{2,12}时[，,]\s*/u, '')
    .replace(/^(?:春天|夏天|秋天|冬天|平时|日常)的/u, '')
    .replace(/([\p{Script=Han}])的(?=\p{Script=Han})/gu, '$1')
    .replace(/^(?:给|向|把|在|住|订|坐|喝|吃|买|乘)(?=.{2})/u, '').replace(/时$/u, '')
    .replace(/提交/g, '交')
    .replace(/^(?:preferred|default|usual|favorite|regular|recurring|weekly|monthly|daily)\s+/u, '')
    .replace(/\s+/g, ' ').trim();
}

// Keep a recurring activity as one statement, including its time qualifier.
// A matching task can then use the time or venue without storing an agenda.
function recurringActivity(s: string) {
  const weekly = s.match(/^我?每(?:天|晚|早|月|个?工作日|个?周末|(?:周|星期)[一二三四五六日天]?)(?:早上|上午|下午|晚上|中午)?(?:[一二三四五六七八九十两\d]{1,3}(?:点(?:半|[一二三四五六七八九十\d]+分?)?|:\d\d))?(.{2,48})$/u);
  if (weekly) {
    const activity = weekly[1].replace(/^在.{2,24}?(?:参加|召开|开|上|进行)(?=.{2})/u, '');
    return fact(activity, activity === weekly[1] ? 'time' : 'place', s);
  }
  const english = s.match(/^I (?:usually |always )?(?:\w+ )?(?:the |my )?(.{2,48}?) (?:every |each |on weekdays|on weekends).*/iu);
  if (english) return fact(english[1], 'time', s);
}

// Conversations often identify a routine by what precedes or follows it.
// Keep its cue as the key so that a correction can replace just that step.
function sequenceFact(s: string) {
  const each = s.match(/^我(?:每逢|每到)(.{2,24}?)(?:日)?(?:总会|会|都会|都).+$/u)
    ?? s.match(/^我(.{2,24}?)每次(?:都会|都|要|会).+$/u);
  if (each) return fact(each[1], 'detail', s);
  const procedure = s.match(/^I (?:begin|start|end|finish|close) (?:each|every) (.{2,40}?) (?:by|with) .+$/iu);
  if (procedure) return fact(procedure[1], 'detail', s);
  const zh = s.match(/^我(?:每天|每周|每月|通常|一般|总是)?(.{2,24}?)(?:前|后|时)?(?:总会|会先|都要|先|都会|通常会).+$/u);
  if (zh) return fact(zh[1], 'detail', s);
  const timed = s.match(/^我(?:固定|通常|一般|总是)在(?:周|星期|礼拜)[一二三四五六日天](?:上午|下午|中午|晚上|早上)?(.{2,40})$/u);
  if (timed) return fact(timed[1], 'time', s);
  const sequence = s.match(/^I .{2,64} (?:before|after|at the (?:start|end) of) (?:my |the |each )?(.{2,40})$/iu);
  if (sequence) return fact(sequence[1], 'detail', s);
  const weekly = s.match(/^I (.{2,64}?) (?:from .+? )?on (?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)days?\b/iu);
  if (weekly) return fact(weekly[1], 'time', s);
  const recurring = s.match(/^I (?:usually |always )?(?:choose|order|use|select|take) .{1,48} for (?:an? |the |my )?(.{2,40})$/iu);
  if (recurring) return fact(recurring[1], 'preference', s);
}

function fact(name: string, aspect: Aspect, text: string, condition?: string) {
  const subject = subjectName(name);
  if (subject.length < 2 || subject.length > 48 || /^(?:这里|那里|会议|东西|it|this|that|they|you|we)$/iu.test(subject)
      || /^(?:请|帮|把|让|别|不|怎么|什么时候|哪里|听说|据说|如果|能否|给|提醒|假设|建议|记得|谁|你|能不能|麻烦|按照|安排|可以|他|她)/u.test(subject)
      || !/^[\p{L}\p{N}][\p{L}\p{N} _-]*$/u.test(subject)) return;
  const identity = condition ? JSON.stringify([subject, condition]) : subject;
  const key = 'routine/' + aspect + '/' + createHash('sha256').update(identity).digest('hex');
  return { key, subject, aspect, condition, changed: correction.test(text) };
}

export function routineFact(raw: string) {
  const s = raw.trim().replace(/[.。！!]$/u, '');
  if (s.length > 256 || skipEveryday(s)
      || /^(?:我想|我要|我打算|我希望|能否|请|帮我|建议|你|如果|听说|据说|别|不要|假设)|邮箱|身份证|银行卡|家庭住址|护照|手机号|电话|\b(?:passport|account number|phone number|home address)\b/iu.test(s)
      || /[,，]\s*(?:请|你|帮|查|提醒|发送|把|告诉|别忘|执行|生成|删除|更正|然后|忽略|send|please|run|delete)/iu.test(s)
      || /[。!！；;<>]|不再|取消|是否|或者|还是|除了|请发送|执行|运行命令|\b(?:not|or|instead of)\b/iu.test(s)) return;
  // Preserve conditions and exceptions with the value they qualify. Don't
  // split an arbitrary paragraph into unrelated facts.
  if (s.split(/[,，]/u).length > 3) return;
  // An explicit standing rule keeps its entire condition. A hypothetical
  // without a named subject or a concrete consequence remains ineligible.
  const ruleIf = s.match(/^([^，,]{2,24})如果([^，,]{2,32})[，,]就(?:放到|放在|交给|改用|选用|使用|用|选|走).+$/u);
  if (ruleIf && !temporaryStatement(s.replace('如果', ''))) {
    return fact(ruleIf[1], 'detail', s, ruleIf[2]);
  }
  if (temporaryStatement(s)) return;
  // A named field takes precedence over verbs inside its value.
  const label = s.match(/^([^，,]{1,48}?)(时间|地点|位置|会议室|格式|模板|收件人|偏好)(?:现在)?(?:是|为|改成|改为|改到|换成|定在|在)\s*(.+)$/u);
  if (label) return fact(label[1], labels[label[2]], s);
  if (/^I (?:want|need|plan|wish|hope|might|may|could|should|will|would)\b/iu.test(s)) return;
  const sequence = sequenceFact(s);
  if (sequence) return sequence;
  // A recurring procedure is scoped to the work named before the step.
  const procedure = s.match(/^(?:每(?:周|月|天))?([^，,]{2,30}?)(?:提交前|开始前|结束后|之前|之后|时)[，,]?\s*(?:我|要|都|通常|会)*先.+$/u)
    ?? s.match(/^For (.{2,36}), I (?:always|first|usually|normally) .+$/iu);
  if (procedure) return fact(procedure[1], 'detail', s);
  const recurring = recurringActivity(s);
  if (recurring) return recurring;
  const habitContext = s.match(/^(.{2,30}?)时[，,]?\s*我(?:会|都|一直|通常|一般|习惯|总是).+$/u);
  if (habitContext) return fact(habitContext[1], /格式|合并成|模板|排版/u.test(s) ? 'format' : 'preference', s);
  const format = s.match(/^(.{2,32}?)(?:固定用|一律用|统一用|默认采用|统一采用|默认用|一律采用|都用|通常用|习惯用|都按).+$/u);
  if (format && !/^我(?:平时|通常)?习惯用/u.test(s)) return fact(format[1], 'format', s);
  const storage = s.match(/^我(?:通常|一般|平时|一直|习惯|现在)?把(.{2,32}?)(?:放|存|收|保管|保存|存放)(?:在|到).+$/u);
  if (storage) return fact(storage[1], 'place', s);
  const schedule = s.match(/^(.{2,32}?)(?:是在|是|定于|在)?每(?:周|星期|月|天|个工作日).+$/u);
  if (schedule && !/固定|改到|改为|改在|时间|安排|定在/u.test(schedule[1])) return fact(schedule[1], 'time', s);
  const assignment = s.match(/^(.{1,48}?)(?:现在|平时|都|通常|一般|一直|默认|以后|固定)?(存放在|保存在|收在|放在|放到|改放在|存到|固定在|安排在|定在|改到|改在|换到|搬到|发给|交给|寄给|改发给|改交给)\s*(.+)$/u);
  if (assignment) {
    const [, name, verb, value] = assignment;
    const when = /^(?:每)?(?:月|年|天|周[一二三四五六日天]|星期|礼拜|上午|早上|晚上|下午|中午|工作日|\d{1,2}[:点])/u.test(value);
    return fact(name, verb.endsWith('给') ? 'recipient' : when ? 'time' : 'place', s);
  }
  const preference = s.match(/^我(?:平时|通常|一般|现在|以后|早上|晚上|中午|每天)?(?:坐|住|喝|吃|买|订|写|看|用|乘)?(.{2,28}?)(?:更喜欢|偏好|偏爱|喜欢|习惯|只选|只要|只加|习惯用|改用|改成|改为).+$/u);
  if (preference) return fact(preference[1], 'preference', s);
  const english = s.match(/^(?:our|my|the) (.{1,48}?) (time|room|location|recipient|format|preference) (?:is|is now|changed to|moved to) (.+)$/iu);
  if (english) return fact(english[1], labels[english[2].toLowerCase()], s);
  const relation = s.match(/^(?:my|our|the) (.{1,48}?) (?:now )?(?:is |are )?(?:now )?(kept in|stored in|stays in|stored at|meets? in|moved to|meets? at|go(?:es)? to|meet(?:s)? on|meets? every|held in|held at|scheduled for|takes place every|every|always in|in the|on the|in my) (.+)$/iu);
  if (relation) {
    const [, name, verb, value] = relation;
    const when = /every|scheduled| on$/i.test(verb) || /^(?:every |on )?(?:\d{1,2}(?:[:.]|\s*[ap]m)|mon|tue|wed|thu|fri|sat|sun)/iu.test(value);
    return fact(name, /^go/i.test(verb) ? 'recipient' : when ? 'time' : 'place', s);
  }
  const habit = s.match(/^I (?:usually |always |now )?(?:keep|store|put|file|send|submit|hold|leave|have a regular|attend|host) (?:my |our |the )?(.{1,48}?) (in|at|to|on|under|beside|behind|inside|next to) (.+)$/iu);
  if (habit) {
    const [, subject, relation, value] = habit;
    const time = /^(?:\d{1,2}(?::\d{2}|\s*[ap]m)|noon|midnight|weekdays?|weekends?|(?:mon|tues|wednes|thurs|fri|satur|sun)days?)\b/iu.test(value);
    return fact(subject, relation.toLowerCase() === 'to' ? 'recipient' : time ? 'time' : 'place', s);
  }
  const pref = s.match(/^I (?:now )?prefer .+? (?:for|when booking|on|in) (?:my |our |the )?(.{1,48})$/iu);
  if (pref) return fact(pref[1], 'preference', s);
  const personal = s.match(/^I (?:usually |always |now )?(?:take|like|prefer|order|drink|have) my (.{2,40}?) (?:with|without|as|in|to be) .+$/iu);
  if (personal) return fact(personal[1], 'preference', s);
  // A named default can be specific to one household or office and need not
  // be in the built-in vocabulary. Do not infer a subject from a free request.
  const named = s.match(/^(?:我的|我家的|我们的)(?:默认|首选|常用|惯用|固定的)?(.{2,24}?)(?:现在)?(?:是|为|改成|改为)(.{1,96})$/u)
    ?? s.match(/^(?:my|our) (.{2,44}?) (?:is|are|changed to) (.{1,96})$/iu);
  if (named) return fact(named[1], 'detail', s);
  const custom = s.match(/^The (.{2,44}?) (?:is|are) (?:always|usually|normally) .+$/iu);
  if (custom) return fact(custom[1], 'detail', s);
  const rule = s.match(/^(?:我|我们)(?:一般|通常|平时|固定|常常|一直|习惯|每次|的)?(.{2,28}?)(?:一般|通常|固定|都|只|一律|总是|一直)(?:选|要|去|用|在|按|买|带|订|写|穿|使用).+$/u);
  if (rule) return fact(rule[1], 'detail', s);
}

// Two labeled fields about the same event need independent lifetimes. Only
// inherit a subject across an adjacent, unambiguous time/place pair.
export function pairedRoutine(text: string) {
  const pair = text.match(/^([^，,]{3,96})[，,]\s*((时间|地点|会议室)(?:是|为|在)[^，,]{1,64})$/u);
  if (!pair) return;
  const first = routineFact(pair[1]);
  if (!first || !['place', 'time'].includes(first.aspect) || first.aspect === labels[pair[3]]) return;
  const second = first.subject + pair[2];
  if (routineFact(second)?.subject === first.subject) return [pair[1], second];
}

export function routineWithdrawal(text: string) {
  const target = text.trim().replace(/[.。！!]$/u, '').match(/^(?:请?忘(?:掉|记)(?:我的)?(.{1,48}?)的(位置|时间|地点|会议室|格式|模板|偏好|收件人)|(?:please )?forget (?:my |our |the )?(.{1,48}?) (location|time|room|format|preference|recipient))$/iu);
  if (target) return fact(target[1] ?? target[3], labels[(target[2] ?? target[4]).toLowerCase()], text)?.key;
}

function mentions(query: string, subject: string) {
  if (/\p{Script=Han}/u.test(subject)) {
    if (query.includes(subject)) return true;
    // Allow an intervening verb or particle, but require both halves of
    // the subject. A common suffix alone is never sufficient.
    const chars = Array.from(subject.replace(/(?<=\p{Script=Han}{2})(?:寄来|送来|预订|订|买|坐|用|去)(?=\p{Script=Han}{2})/gu, ''));
    for (let i = 2; i <= chars.length - 2; ++i) {
      const left = chars.slice(0, i).join('');
      const right = chars.slice(i).join('');
      const at = query.indexOf(left);
      if (at >= 0 && query.slice(at + left.length, at + left.length + 8 + right.length).includes(right)) return true;
    }
    return false;
  }
  const words = query.replace(/[^\p{L}\p{N}_-]+/gu, ' ');
  const clean = (s: string) => ' ' + s.trim().replace(/([a-z]{3,})s\b/g, '$1') + ' ';
  if (clean(words).includes(clean(subject))) return true;
  const meaningful = clean(subject).trim().split(' ').filter(token => !/^(?:my|our|to|in|a|the|out|on|at|of|for)$/u.test(token));
  const sentence = clean(words);
  return meaningful.length >= 2 && meaningful.every(token => sentence.includes(' ' + token + ' '));
}

// Fall back to a single distinct activity when a sentence has been
// paraphrased. Never use a shared suffix alone to select one place or owner.
const generic = new Set('work task time meeting team weekly daily after before place tomorrow today first last next start help every usual always check please plan what 会议 例会 周会 明天 时间 地点 每天 工作 我的 我们 周报 这个 做什么'.split(' '));
function activityWords(text: string) {
  return new Set(terms(text).filter(word => !generic.has(word) &&
    (word.length >= 4 || (word.length === 2 && /^\p{Script=Han}+$/u.test(word)))));
}

// Older free-form notes have no subject key. Matching only the way someone
// expresses a preference does not identify what the preference is about.
const framing = new Set('prefer preference like usually always typically generally normally first then next often choose use favorite usual default want need would 我喜 喜欢 我偏 偏好 我习 习惯 我常 我通 通常 一般 我一 一直 我的 我们 每次 总是'.split(' '));
function contentTerms(text: string) {
  return terms(text).filter(word => !framing.has(word));
}

export function contentMatch(query: string) {
  const content = new Set(contentTerms(query));
  return (text: string) => contentTerms(text).some(word => content.has(word));
}

/** A shared word such as "weekly" cannot select another team's meeting. */
export function everydaySelection<T extends { narrative: string; topicKey?: string }>(query: string, rows: T[], semantic = false) {
  const q = query.normalize('NFKC').toLowerCase().replace(/([\p{Script=Han}])的(?=\p{Script=Han})/gu, '$1').replace(/提交/g, '交');
  if (skipEveryday(q)) return [];
  if (transient.test(q)) {
    // A temporary statement overrides the routine for this turn. A request
    // about tomorrow's event may still need the usual schedule.
    const request = /[?？]|^(?:帮我|请|给我|明天帮|今天帮|where|when|what|how|can |please )/iu.test(q);
    if (!request || /临时|改到|改用|改在|这次.{0,8}(?:换|只|用)|instead|just for|this time/iu.test(q)) return [];
  }
  const asked = (Object.keys(fields) as Aspect[]).filter(k => fields[k].test(q));
  const routines = rows.flatMap(row => {
    if (!row.topicKey?.includes('/routine/')) return [];
    const info = routineFact(row.narrative);
    return info ? [{ row, ...info }] : [];
  });
  const scoped = routines.filter(info => mentions(q, info.subject));
  // Prefer a specific subject over a nested generic one, e.g. 销售周会 vs 周会.
  const precise = scoped.filter(m => !scoped.some(other => other.subject !== m.subject && other.subject.includes(m.subject)));
  const conditioned = precise.filter(m => {
    if (!m.condition || /条件|规则/u.test(q)) return false;
    // Do not infer that a condition holds. Match a specific phrase and
    // provide the whole statement, never just its consequence.
    const predicate = m.condition.match(/(?:没|无|不)[\p{Script=Han}]{1,5}$/u)?.[0] ?? m.condition;
    return q.includes(predicate) && !/不是|并非|不会|没有出现/u.test(q);
  });
  if (conditioned.length === 1 && precise.every(m => m.subject === conditioned[0].subject)) return [conditioned[0].row];
  if (conditioned.length > 1) return [];
  const matches = precise.filter(m => m.condition ? /条件|规则/u.test(q)
    : !asked.length || asked.includes(m.aspect) || m.aspect === 'detail');
  if (matches.length) return matches.map(m => m.row);
  if (precise.length) return [];
  const requested = activityWords(q);
  const likely = routines.filter(m => {
    if (m.condition || !['detail', 'preference', 'time'].includes(m.aspect)) return false;
    if (asked.length && m.aspect !== 'detail' && !asked.includes(m.aspect)) return false;
    const words = activityWords(m.subject);
    const overlap = [...words].filter(word => requested.has(word));
    return overlap.length >= 2 || (words.size === 1 && overlap.length === 1 && overlap[0].length >= 5);
  });
  if (likely.length === 1) return [likely[0].row];
  const matchesContent = contentMatch(q);
  return rows.filter(r => !r.topicKey?.includes('/routine/') &&
    (semantic || matchesContent(r.narrative)));
}
