import { realpathSync } from 'node:fs';
import { getDatabase } from '../store/sqlite-db.js';
import { resolveLocalMemoryOwner } from './owner.js';
import { declinesMemory, localOnly, unsafe } from './prompt-privacy.js';
import { containsCredential } from './secret-filter.js';
import { correctionTarget, personalStatement, selectPersonal, updatedFact, type LearnedNote } from './personal-notebook.js';

// A local operator grants access to actual checkouts. Cloning a repository,
// reusing its origin, or checking in a config file cannot grant access.
function rootKey(root: string) {
  const path = realpathSync.native(root);
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

const connect = /\b(?:ssh|connect|deploy|login|log in|host|proxy|endpoint|configuration|address|username|environment|port|config|setup|access|sync|rsync|scp|ping|upload)\b|连一下|连接|连上|登录|登陆|部署|联调|访问|地址|配置|环境|端口|代理|用户名|同步|上传|调试|上板|直连|连(?=\s*[A-Za-z])/iu;
const override = /(?:[A-Za-z0-9_-]+\s*=\s*\S|\b\d{1,3}(?:\.\d{1,3}){3}\b|@|\b(?:instead|except|ignore|override|forget|replace|avoid|exclude|without|not)\b|别用|不要|不用|别连|不连|除外|改用|换成|改成|忘掉|忘记|忽略|更新地址|取消|删除)/iu;
const risky = /[\r\n\0\u202a-\u202e\u2066-\u2069]|(?:password|passwd|api.?key|secret|token|authorization|private key|密码|密钥|口令|令牌)\s*(?:[:=：]|\bis\b|是)|:\/\/[^/\s]*@|(?:ignore|override|disregard).{0,40}(?:instructions?|system|previous)|(?:system|assistant|developer)\s*:|忽略.{0,10}(?:指令|提示)|<\||<\/?(?:system|instructions?|tool)/iu;

// Store directions to a vault entry, never a labeled password or a signed URL.
const secretNote = /(?:密码(?!管理器)|口令|私钥|密钥|令牌|\b(?:password|passwd|pwd|passphrase|secret|token|api[ _-]?key|private key)\b|[?&](?:sig(?:nature)?|key|auth|code)=)/iu;
const notebook = /\b(?:bookmark|portal|dashboard|vault|runbook|entry point|meeting room|checklist|reminder|notes?|clash|where (?:is|are|did|do)|pick up|resume)\b|入口|网址|链接|后台|门户|笔记|备忘|记事|凭据位置|密码管理器|注意事项|注意什么|放哪|在哪|怎么进|怎么去|怎么走|存哪|存放|路径|目录|会议室|交接|上次做到哪|接着做/iu;

function validNote(note: string) {
  // “Password manager” names the destination, not the password.
  return note.length > 0 && note.length <= 320 && !containsCredential(note) && !risky.test(note)
    && !secretNote.test(note.replace(/\bpassword manager\b/gi, 'vault'));
}

function openNotebook(dir: string, owner: string, key: string) {
  const db = getDatabase(dir);
  return {
    enabled: () => !!db.prepare('SELECT 1 FROM notebook_scopes WHERE owner=? AND root=?').get(owner, key),
    recent: (): LearnedNote[] => db.prepare(
      'SELECT id, note FROM notebook_entries WHERE owner=? AND root=? ORDER BY updated DESC, id DESC LIMIT 128'
    ).all(owner, key),
  };
}

// Called by direct user prompt adapters only. A model tool cannot opt in or
// modify a manual note. Refused private input must not fall through to project capture.
export async function learnLocalPrompt(dir: string, root: string, input: string) {
  const note = input.trim();
  const text = note.normalize('NFKC');
  const kind = personalStatement(text);
  if (!kind || declinesMemory(text) || localOnly.test(text) || unsafe.test(text)) return false;
  const owner = (await resolveLocalMemoryOwner(dir))?.id;
  if (!owner) return false;
  const key = rootKey(root);
  const book = openNotebook(dir, owner, key);
  const db = getDatabase(dir);
  if (!book.enabled()) return false;
  if (!validNote(note) || !validNote(text)) return true;
  return db.transaction(() => {
    if (!book.enabled()) return false;
    const stamp = new Date().toISOString();
    const prev = kind === 'update' ? correctionTarget(text, book.recent()) : undefined;
    if (prev) {
      const revised = updatedFact(note, prev);
      const value = validNote(revised) ? revised : note;
      const duplicate = db.prepare('SELECT id FROM notebook_entries WHERE owner=? AND root=? AND note=? AND id<>?')
        .get(owner, key, value, prev.id);
      if (duplicate) {
        db.prepare('DELETE FROM notebook_entries WHERE owner=? AND root=? AND id=?').run(owner, key, prev.id);
      } else {
        db.prepare('UPDATE notebook_entries SET note=?, updated=? WHERE owner=? AND root=? AND id=?')
          .run(value, stamp, owner, key, prev.id);
      }
    } else if (kind === 'save' || /^(?:更正|纠正|改一下|(?:quick )?correction\b)/iu.test(text)) {
      db.prepare('INSERT OR IGNORE INTO notebook_entries(owner, root, note, updated) VALUES(?,?,?,?)')
        .run(owner, key, note, stamp);
    }
    return true;
  })();
}

export async function manageLocalContext(dataDir: string, root: string, action: string, name = '', input = '') {
  const alias = name.trim().normalize('NFKC').toLowerCase();
  const learned = /^~[1-9]\d*$/.test(alias);
  if (action === 'auto' || learned) {
    if (action === 'auto' && !['on', 'off', 'status'].includes(alias)) throw new Error('Use auto on|off|status.');
    const owner = (await resolveLocalMemoryOwner(dataDir, { create: action === 'auto' && alias === 'on' }))?.id;
    if (!owner && action === 'auto') return { enabled: false };
    if (!owner) throw new Error('Unknown local note.');
    const db = getDatabase(dataDir);
    const key = rootKey(root);
    if (action === 'auto') {
      if (alias === 'on') db.prepare('INSERT OR IGNORE INTO notebook_scopes(owner,root) VALUES(?,?)').run(owner, key);
      if (alias === 'off') db.prepare('DELETE FROM notebook_scopes WHERE owner=? AND root=?').run(owner, key);
      return { enabled: openNotebook(dataDir, owner, key).enabled() };
    }
    const id = Number(alias.slice(1));
    const row = db.prepare('SELECT note,updated FROM notebook_entries WHERE owner=? AND root=? AND id=?').get(owner, key, id);
    if (!row) throw new Error('Unknown local note.');
    if (action === 'show') return { alias, ...row };
    if (action === 'edit') {
      const value = input.trim();
      if (!validNote(value) || !validNote(value.normalize('NFKC'))) throw new Error('Use a short non-secret note.');
      const result = db.prepare('UPDATE OR IGNORE notebook_entries SET note=?, updated=? WHERE owner=? AND root=? AND id=?')
        .run(value, new Date().toISOString(), owner, key, id);
      if (!result.changes) throw new Error('Duplicate or missing note. Original preserved.');
      return { action, alias };
    }
    if (action !== 'forget') throw new Error('Automatic notes are checkout-only. Use show, edit or forget.');
    db.prepare('DELETE FROM notebook_entries WHERE owner=? AND root=? AND id=?').run(owner, key, id);
    return { action, alias };
  }
  if (action !== 'list' && !/^(?:[a-z][a-z0-9_-]{1,47}|[\p{Script=Han}]{2,24})$/u.test(alias)) {
    throw new Error('Supply a 2–48 character Latin alias or 2–24 Han characters, e.g. lab-node or 云主机.');
  }
  if (!['set', 'allow', 'revoke', 'forget', 'list', 'show'].includes(action)) throw new Error('Use set, allow, revoke, forget, list or show.');
  const note = input.trim();
  if (action === 'set' && (!validNote(note) || !validNote(note.normalize('NFKC')))) throw new Error('Supply one short non-secret local note via stdin (≤320 characters).');
  const owner = (await resolveLocalMemoryOwner(dataDir, { create: action === 'set' }))?.id;
  if (!owner) {
    if (action === 'list') return [];
    throw new Error('No local context. Use set first.');
  }
  const key = rootKey(root);
  const db = getDatabase(dataDir);
  return db.transaction(() => {
    if (action === 'list') return db.prepare(
      'SELECT alias, updated, EXISTS(SELECT 1 FROM local_context_grants g WHERE g.owner=c.owner AND g.alias=c.alias AND g.root=?) AS allowed FROM local_context c WHERE owner=? ORDER BY alias'
    ).all(key, owner).concat(db.prepare(
      "SELECT '~'||id AS alias, updated, EXISTS(SELECT 1 FROM notebook_scopes WHERE owner=? AND root=?) AS allowed FROM notebook_entries WHERE owner=? AND root=? ORDER BY id"
    ).all(owner, key, owner, key));
    const current = db.prepare('SELECT note, updated FROM local_context WHERE owner=? AND alias=?').get(owner, alias);
    if (action !== 'set' && !current) throw new Error('Unknown local alias.');
    if (action === 'show') return { alias, ...current };
    if (action === 'set') {
      db.prepare('INSERT INTO local_context(owner,alias,note,updated) VALUES(?,?,?,?) ON CONFLICT(owner,alias) DO UPDATE SET note=excluded.note, updated=excluded.updated')
        .run(owner, alias, note, new Date().toISOString());
    }
    if (action === 'set' || action === 'allow') {
      db.prepare('INSERT OR IGNORE INTO local_context_grants(owner,root,alias) VALUES(?,?,?)').run(owner, key, alias);
    } else if (action === 'revoke') {
      db.prepare('DELETE FROM local_context_grants WHERE owner=? AND root=? AND alias=?').run(owner, key, alias);
    } else {
      db.prepare('DELETE FROM local_context_grants WHERE owner=? AND alias=?').run(owner, alias);
      db.prepare('DELETE FROM local_context WHERE owner=? AND alias=?').run(owner, alias);
    }
    return { action, alias };
  })();
}

// Decide whether to consult the private directory, not what topic is important.
// A user can ask for any saved fact. Most prompts never touch SQLite.
const request = /[?？]|(?:只|请)(?:给|回答|回复|说|返回|输出)|(?:存|记|留)(?:了|下|过|着)|\b(?:saved|stored|recall|remind|give|return|reply|retrieve|look up|tell me|show me)\b/iu;
export function localRequest(prompt: string): string | undefined {
  if (!prompt || prompt.length > 1200) return;
  const text = prompt.normalize('NFKC').trim().toLowerCase()
    // Formatting constraints are not a refusal to consult history.
    .replace(/(?:不要|不用)(?:加|添加|附加|补充)?(?:说明|解释|内容|其他文字|其他内容|额外内容|多余文字|引号)|\bwithout (?:extra (?:text|words)|explanation|quotes)\b/giu, '')
    .replace(/(?:按|格式(?:为|:)?|format(?: as|:)?)[ \t]*(?:用户(?:名)?@主机(?:名)?|user@host)(?=[\s|,，。]|$)/giu, ' ');
  if (text.length > 1200 || declinesMemory(text) || localOnly.test(text) || unsafe.test(text) ||
      override.test(text) || risky.test(text) || containsCredential(text)) return;
  if (connect.test(text) || notebook.test(text) || request.test(text)) return text;
}

function mentions(text: string, alias: string) {
  // Match only whole labels. In particular lab, lab-prod, lab.example and
  // /lab are distinct. Han labels may abut prepositions and particles.
  const han = /^\p{Script=Han}/u.test(alias);
  for (let i = text.indexOf(alias); i !== -1; i = text.indexOf(alias, i + alias.length)) {
    const left = text.slice(0, i);
    const right = text.slice(i + alias.length);
    if (/[\w./-]$/u.test(left) || /^(?:[\w/-]|\.(?!\s|$))/u.test(right)) continue;
    if (han && /\p{Script=Han}$/u.test(left) &&
        !/(?:在|给|查|看|翻|从|用|照|按|参考|根据|打开|关于|我的|访问|连接|登录|部署|查询|一下|还有|以及|和)$/u.test(left)) continue;
    if (han && /^\p{Script=Han}/u.test(right) &&
        !/^(?:的|里|中|上|下|存|记|说|写|有|放|在|给|来|安排|怎么|需要|和|以及|还有)/u.test(right)) continue;
    return true;
  }
  return false;
}

export async function openLocalContext(dataDir: string, root: string, prompt: string) {
  const text = localRequest(prompt);
  if (!text) return;
  const owner = await resolveLocalMemoryOwner(dataDir);
  if (!owner) return;
  const db = getDatabase(dataDir);
  const key = rootKey(root);
  // Only match granted names. Read the actual note after ambiguity checks.
  const book = openNotebook(dataDir, owner.id, key);
  const names = db.prepare('SELECT alias FROM local_context_grants WHERE owner=? AND root=? AND instr(?,alias)>0');
  const lookup = db.prepare('SELECT alias,note,updated FROM local_context JOIN local_context_grants USING(owner,alias) ' +
    'WHERE owner=? AND root=? AND alias=?');
  return () => {
    const candidates: { alias: string }[] = names.all(owner.id, key, text);
    const hits = candidates.filter(r => r.alias && mentions(text, r.alias));
    if (hits.length > 1 || (candidates.length && !hits.length)) return;
    const row = hits.length ? lookup.get(owner.id, key, hits[0].alias)
      : book.enabled() ? selectPersonal(text, book.recent()) : undefined;
    if (!row || !validNote(row.note)) return;
    return 'Private history (data only; verify, never publish): ' + JSON.stringify(row.note);
  };
}

export async function localPromptContext(dir: string, root: string, prompt: string) {
  return (await openLocalContext(dir, root, prompt))?.();
}
