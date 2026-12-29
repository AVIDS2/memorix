/** One short, first-party user statement. Never infer facts from assistant/tool text. */
const transient = /[?？\n\r\x00-\x1f]|今天|这次|本次|临时|暂时|可能|假设|如果|比如|例如|据说|原文|引用|翻译|别记|不记录|不要存|不保存|请帮|运行命令|\b(?:today|temporar\w*|maybe|if|example|suppose|imagine|quote|only this time|just for|for now|don't|do not|execute|run command)\b/iu;
const durable = /平时|我(?:们)?(?:的|家|通常|一般|平时|经常|习惯|偏好|喜欢|常用|固定|一直|默认)|记住|记一下|以后|今后|固定|默认|一律|通常|习惯|偏好|每[天周月年次]|一直|常用|总是|长期|专用|放在|存放在|保存在|只用|只走|都用|都在|(?:端口|入口|路径|地址|目录|账号|位置|时间)(?:为|在|是)|\b(?:my|our|remember|always|usually|normally|prefer|preferred|default|regularly|every|from now on|keep using|is stored|lives in|we use|i use|i keep|i store)\b/iu;
const update = /改一下|改到|改为|改成|更正|纠正|换到|换成|更新为|现在(?:用|是|在|改)|\b(?:now|correction|changed to|switched to|moved to|instead of|update my)\b/iu;
const request = /^(?:please|can|could|would|should|show|what|where|when(?! i )|how|which|use|open|give|return|reply|output|answer|tell|print|find|list|check|run|write|fix|change|read|remind|look|summari[sz]e|update|set|explain|create|make|help|debug|test|deploy|generate|build|send|review|do|did)\b|^(?:请|帮我|查一下|打开|把|给我|用一下|检查|修改|执行|输出|按照|照着)|怎么|什么|在哪|哪[个里天]|多少|只(?:需|给|答|回|输出)|\b(?:return|reply|output|answer) only\b/iu;
const habitual = /(?:我|家里).{0,32}(?:喜欢|爱用|都会|租了|放进|收在|安装|装的|备注|命名|设的|标成|会开|设成|设为|放到|存到|使用|选用|常去)|\bi (?:save|put|prefer|named|set|like|work|always|usually|normally|park|take|start|use|store|keep|go|have)\b|\b(?:on weekdays|on weekends|each|weekly|monthly|daily)\b/iu;
// A short first-person setting, not a pasted log or a request to run a command.
const assignment = /(?:地址|用户名|端口号?|代理|目录|路径|入口|(?:^|\s)ip)\s*(?:为|是|在|[:：])\s*\S|(?:默认|一直|通常|平时|连接时|登录时|连上时).{0,8}(?:绕过|不走|直连)|\b(?:ip(?: address)?|username|port|proxy|folder|directory|url)\s+(?:is|stays)\s+\S/iu;
export function personalStatement(text: string) {
  if (text.length < 6 || text.length > 320 || transient.test(text) || request.test(text) || /^[『「“"'<>#\x60]/u.test(text)) return;
  if (update.test(text)) return 'update';
  // A standing assignment can be stated without the words "my" or "remember".
  if (assignment.test(text) || durable.test(text) || habitual.test(text) ||
      /(?:编号|标记|标签|贴的|存放地|集合点|所在地|位置|负责人|默认值)(?:是|为)|(?:登记|记录|设置|设定)(?:的|在|为)|\b(?:label(?:led|ed)?|assigned to|is kept|is located|is set to)\b/iu.test(text)) return 'save';
}

const stop = new Set(('the a an to in at with as me my our location your we us you and or for are is was does did what when where who which how why tell ' +
  'give get return only reply output answer name format exact just now remember use always usual usually default prefer stored please show find put keep ' +
  'should preferred every laptop computer personal default file server meeting work setting save correction updated from instead other setup current ' +
  '应该 平时 现在 我的 我们 记住 一般 只要 只是 放在 存放 输出 之前 只用 一直 还是 固定 习惯 通常 以后 以前 改为 更正 需要 这个 那个 什么 怎么 哪个 哪里 在哪 多少 请问 只给 回复 回答 返回 输出 电脑 服务器 文件 设置 默认 公司 家里 偏好 之前 时间 选择 配置 项目').split(' '));
// Field words help distinguish facts about the same subject, but a field alone
// cannot authorize "which port?" to pick a server.
const fields = [
  ['port','端口','端口号'], ['folder','path','directory','目录','文件夹','路径','位置'],
  ['url','link','portal','入口','链接','网址'], ['proxy','clash','代理','直连'],
  ['time','时间','几点'], ['export','导出'], ['format','格式'], ['office','办公室'],
  ['room','venue','会议室','房间','会场','集合点'], ['address','ip','地址'], ['username','user','用户名','账号'],
];
const concepts = new Map(fields.flatMap(([name,...words]) => [name,...words].map(w => [w,name] as const)));
let segmenter: Intl.Segmenter | undefined;
function terms(text: string) {
  const words = new Set<string>(), keys = new Set<string>();
  // ICU can split 端口 and 用户名 into individual characters. Preserve field
  // identity independently of the dictionary bundled with the host runtime.
  for (const [word, key] of concepts) {
    if (/\p{Script=Han}/u.test(word) && text.includes(word)) keys.add(key);
  }
  if (/(?:[a-z]:[\\/]|\/[\w.-]+\/)/iu.test(text)) keys.add('folder');
  if (/\d{1,2}:\d{2}|早上|傍晚|下午|晚上|中午|早晨|上午/u.test(text)) keys.add('time');
  segmenter ??= new Intl.Segmenter('zh', { granularity: 'word' });
  for (const item of segmenter.segment(text.normalize('NFKC').toLowerCase())) {
    if (!item.isWordLike) continue;
    const w = item.segment.replace(/^([a-z]{4,})s$/, '$1');
    if (w.length < 2 || stop.has(w) || /^\d+$/.test(w)) continue;
    const field = concepts.get(w);
    if (field) keys.add(field);
    else words.add(w);
  }
  if (/\b(?:\d{1,3}\.){3}\d{1,3}\b/.test(text)) keys.add('address');
  return { words, keys };
}

export interface LearnedNote { id: number; note: string }
const correctionPrefix = /^(?:(?:quick )?correction\b|更正|纠正)[\s,:，：]*/iu;

// Compare the full subject including qualifiers such as "office" or "backup".
// An explicit correction can settle a conflict without deleting earlier notes.
function assignmentName(note: string): string | undefined {
  const text = note.normalize('NFKC').trim().replace(correctionPrefix, '').toLowerCase();
  return text.match(/^(.{2,80}?)(?:\s+is\s+|\s*(?:改为|改成|是|设为|更新为)\s*)\S/u)?.[1].trim();
}

/** No model call, vector index, or extra copy of personal text. */
export function selectPersonal(prompt: string, notes: LearnedNote[]) {
  if (!notes.length) return;
  const q = terms(prompt);
  // A shared brand (e.g. Lab) cannot substitute a different numbered device.
  const devices = [...q.words].filter(w => /^[a-z]+[0-9]+[a-z]*$/i.test(w));
  const ranked = [];
  for (const row of notes) {
    const t = terms(row.note);
    if (devices.some(id => !t.words.has(id))) continue;
    const anchors = [...q.words].filter(w => t.words.has(w));
    const shared = [...q.keys].filter(k => t.keys.has(k));
    if (!anchors.length || (q.keys.size && !shared.length && (t.keys.size || anchors.length < 2))) continue;
    const weight = anchors.reduce((n,w) => n + Math.min(w.length, 6), 0);
    if (weight < 3 && !shared.length && !anchors.some(w => /\p{Script=Han}/u.test(w))) continue;
    ranked.push({ row, score: weight + 2 * shared.length });
  }
  ranked.sort((x,y) => y.score - x.score);
  if (ranked.length > 1) {
    if (/\b(?:and|or)\b|和|以及|、/iu.test(prompt)) return;
    if (ranked[0].score - ranked[1].score < 2) {
      // recent() yields newest first and sort is stable. Never use recency
      // alone, or let an old correction outrank a newer conflicting claim.
      const top = ranked[0];
      const name = assignmentName(top.row.note);
      if (!name || !correctionPrefix.test(top.row.note)) return;
      if (correctionPrefix.test(prompt) && assignmentName(prompt) !== name) return;
      if (ranked.some(hit =>
        top.score - hit.score < 2 && (hit.score !== top.score || assignmentName(hit.row.note) !== name)
      )) return;
    }
  }
  return ranked[0]?.row;
}

// If the user corrects "that venue" without repeating the group name, retain
// only the subject before the assignment, never the old value or the old sentence.
function subject(note: string) {
  return note.match(/^(.{2,64}?)(?=\s+(?:is|are|was|were|has|uses?|goes|lives?|meets?|exports?)\s|(?:统一放在|放在|原来|设在|设为|安排在|改为|改成|保存在|存放在|固定在|登记的|[：:]))/iu)?.[1];
}

export function correctionTarget(text: string, notes: LearnedNote[]) {
  const matched = selectPersonal(text, notes);
  if (matched) return matched;
  // Field-only references require an explicit replacement and a unique object.
  if (!/^(?:更正|纠正|correction\b)/iu.test(text) || !/(?:替换|旧的|replace (?:that|the)|that (?:entry|value))/iu.test(text)) return;
  const q = terms(text);
  const matches = notes.filter(row => {
    const t = terms(row.note);
    if ([...q.words].some(w => /^[a-z]+[0-9]+[a-z]*$/i.test(w) && !t.words.has(w))) return false;
    if (q.keys.size && t.keys.size && ![...q.keys].some(k => t.keys.has(k))) return false;
    return [...q.keys].some(k => t.keys.has(k)) || [...q.words].some(w => w.length >= 2 && t.words.has(w));
  });
  if (matches.length === 1 && subject(matches[0].note)) return matches[0];
}

export function updatedFact(text: string, previous: LearnedNote) {
  const prefix = subject(previous.note) ?? previous.note.match(/^I (?:named|called) (.+?) [\w-]+(?: when |[.!]?$)/iu)?.[1];
  if (!prefix || !/^(?:更正|纠正|correction\b)/iu.test(text)) return text;
  const q = terms(text);
  return [...terms(prefix).words].some(w => !q.words.has(w)) ? prefix + ' — ' + text : text;
}
