/**
 * Credential forms found in command lines, URLs and key files.
 *
 * Every rule needs a distinctive shape: a named flag, a known client, a token
 * prefix or a PEM header. Three properties matter to callers:
 *   - masking twice gives the same text,
 *   - these rules keep serialized JSON valid: values stop at the closing quote,
 *   - input is scanned in linear time, so repeated groups never overlap.
 */
const MASK = '[REDACTED]';

// A word may also start right after an escaped line break in serialized text.
const START = String.raw`(?:(?<![A-Za-z0-9_])|(?<=\\[nrt]))`;
const FLAG_START = String.raw`(?:(?<![\w-])|(?<=\\[nrt]))`;

// One shell word: nested \\\"escaping\\\", \"escaped\", "double", 'single', cut off after a quote, or bare.
const CLOSED = String.raw`(?=$|[\s;|&)\]}"'\\\x60,.])`;
const QUOTED = String.raw`(?<nested>\\{2,7}")[^"\\\r\n]+\k<nested>|\\"(?:(?!\\")[^"\r\n])+\\"|"(?:\\.|[^"\\\r\n])+"${CLOSED}|'[^'\r\n]+'${CLOSED}|\\?["'][^\s"'\\]+(?=\s|$)|(?:\\"|')[^\s"'\\]+(?="|\\[nrt])`;
const BARE = String.raw`(?:[^\s"'\x60\\]|\\(?![nrt"'])\S)[^\s"'\x60\\]*(?:\\(?![nrt"'])\S[^\s"'\x60\\]*)*`;
const WORD = `(?:${QUOTED}|${BARE})`;
// Directly after an option, a quote may instead close the surrounding string.
const ATTACHED_WORD = String.raw`(?!\\?["'][\s,:;.)}\]])${WORD}`;

const PEM_LABEL = '(?:[A-Z0-9]{1,20} ){0,3}PRIVATE KEY(?: BLOCK)?-----';
const PEM_BLOCK = new RegExp(
  String.raw`(-----BEGIN ${PEM_LABEL})([^-"]*(?:-(?!----)[^-"]*)*)(-----END ${PEM_LABEL})`, 'g');
const PEM_CUT_OFF = new RegExp(
  String.raw`(-----BEGIN ${PEM_LABEL})(?:\s|\\[nr])*[A-Za-z0-9+/=]{16,}(?:(?:\s|\\[nr])+[A-Za-z0-9+/=]+)*`, 'g');

const URL_PASSWORD = /(:\/\/[^\s:@/?#"'<>\\]*:)[^\s/?#"'<>\\]+@/g;

const TOKENS = new RegExp(`${START}(?:${[
  'gh[pousr]_[A-Za-z0-9]{36,}',
  'gl(?:pat|dt|rt|ptt|cbt|soat|ft|imt|agent|oas)-[A-Za-z0-9_-]{20,}',
  'xox[abeoprs]-[A-Za-z0-9-]{10,}',
  'xapp-[0-9]-[A-Za-z0-9-]{10,}',
  'AIza[A-Za-z0-9_-]{35}',
  String.raw`ya29\.[A-Za-z0-9_-]{20,}`,
  'GOCSPX-[A-Za-z0-9_-]{20,}',
  'npm_[A-Za-z0-9]{36,}',
  '(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])',
  '[sr]k_(?:live|test)_[A-Za-z0-9]{16,}',
  'sk-(?:proj|svcacct|admin|ant|or)-[A-Za-z0-9_-]{20,}',
].join('|')})`, 'g');
const SLACK_WEBHOOK = /(hooks\.slack\.com\/(?:services|workflows|triggers)\/)[A-Za-z0-9_/-]{20,}/g;

const BASIC_AUTH = /(authorization\\?["']?\s*[:=]\s*\\?["']?basic\s+)([A-Za-z0-9+/_-]{4,}={0,2})/gi;
const HEADER_TOKEN = /(authorization\\?["']?\s*[:=]\s*\\?["']?(?:bearer|token)\s+)[A-Za-z0-9._~+/=-]{20,}/gi;
// Runs before the key/value rules, which would only take the word "Bearer".
const BEARER = /(Bearer\s+)[A-Za-z0-9._\-/+]{20,}/g;

const KEYS = 'password|passwd|pwd|passphrase|secret|token|api[_-]?key|auth[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret';
// An odd number of backslashes escapes a quote; an even number means it closes the outer string.
const ESCAPED_VALUE = String.raw`(?:\\\\){0,3}\\"[^"\r\n]{6,}(?=")(?<=(?<!\\)(?:\\\\)*\\)"`;
// "password": "value", also when the JSON is itself inside a JSON string.
const JSON_FIELD = new RegExp(
  String.raw`((?:${KEYS})\\{0,7}["']:\s*)(?:${ESCAPED_VALUE}|"(?:\\.|[^"\\\r\n]){6,}"|'[^'\r\n]{6,}')`, 'gi');
const ESCAPED_ASSIGNMENT = new RegExp(
  String.raw`((?:${KEYS})\s*[:=]\s*)${ESCAPED_VALUE}`, 'gi');
const EXTRA_ASSIGNMENT = new RegExp(
  String.raw`((?:[Pp]assphrase|PASSPHRASE|_PASS)\s*[:=]\s*)(\\"(?:(?!\\")[^"\r\n]){6,}\\"|"(?:\\.|[^"\\\r\n]){6,}"|'[^'\r\n]{6,}'|[^\s"'\\,;]{6,})`, 'g');
const AWS_CONFIGURE = /(aws_(?:secret_access_key|session_token)[ \t]+)[A-Za-z0-9/+=]{30,}/gi;
const OPENSSL_PASS = new RegExp(String.raw`(${FLAG_START}-pass(?:in|out)?[ \t]+\\?["']?pass:)[^\s"'\\]+`, 'g');

const TOKEN_OWNER = '(?:access|api|auth|bearer|bot|client|deploy|github|gitlab|hf|id|npm|oauth|private|refresh|registry|secret|security|service|session|slack|user|vault)';
const SECRET_FLAG = new RegExp(
  String.raw`(${FLAG_START}(?:--pass|--?(?!no-)(?:(?:[a-z0-9]+[-_]){0,3}(?:password|passwd|passphrase)`
  + String.raw`|(?:${TOKEN_OWNER}[-_])?token|(?:client|app|api|shared|webhook)[-_]secret|secret`
  + String.raw`|(?:secret[-_])?access[-_]?key|secret[-_]?key|api[-_]?key|auth[-_]?key|(private[-_]?key)))`
  + String.raw`(?:[ \t]+|=|\\?["']\s*,\s*(?=\\?["'])))(?!-)(${WORD})`, 'gi');

/** Words that follow a flag name in a sentence rather than on a command line. */
const PROSE = new Set((
  'a an the to is are was were be been and or but if then when where which that this it its as at by for from in into of on via '
  + 'with without not no has have had can could may might must should will would does do only also always never instead '
  + 'requires required needs takes accepts expects sets reads '
  + 'flag flags option options argument arguments parameter parameters param switch value values field fields '
  + 'authentication prompt prompts support true false null none yes'
).split(' '));

const MYSQL = 'mysql(?:dump|admin|import|show|check|slap|binlog|pump|sh|_upgrade)?|mariadb(?:-(?:dump|admin|import|show|check|slap|binlog))?';
const MONGO = 'mongo(?:sh|dump|restore|export|import|stat|top|files)?';
/** Published container ports, as in: docker run --name mysql -p3306:3306 */
const PORT_MAPPING = /^(?:[\d.]+:)?\d{1,5}(?:-\d{1,5})?:\d{1,5}(?:-\d{1,5})?(?:\/(?:tcp|udp))?$/;

const CLIENT_OPTIONS = [
  // For these clients "-p value" names a database; only the attached form is a password.
  clientOption(MYSQL, `-p`, ATTACHED_WORD),
  clientOption(MONGO, String.raw`-p[ \t]*`, ATTACHED_WORD),
  clientOption('redis-cli', String.raw`-a[ \t]+`, WORD),
  clientOption('sqlcmd', String.raw`-P[ \t]*`, ATTACHED_WORD),
];
const CURL_USER = clientOption(
  'curl', String.raw`(?:-[sSkfLvigIjn]{0,9}[uU][ \t]*|--(?:proxy-)?user(?:[ \t]+|=))`, ATTACHED_WORD);

export function redactCommandCredentials(text: string): string {
  let out = text
    .replace(PEM_BLOCK, (match, begin, body, end) => (/[A-Za-z0-9+/=]{16}/.test(body) ? begin + MASK + end : match))
    .replace(PEM_CUT_OFF, `$1${MASK}`)
    .replace(URL_PASSWORD, `$1${MASK}@`)
    .replace(TOKENS, MASK)
    .replace(SLACK_WEBHOOK, `$1${MASK}`)
    .replace(BASIC_AUTH, (match, prefix, value) => (isBasicAuth(value) ? prefix + MASK : match))
    .replace(HEADER_TOKEN, `$1${MASK}`)
    .replace(BEARER, `$1${MASK}`)
    .replace(AWS_CONFIGURE, `$1${MASK}`)
    .replace(OPENSSL_PASS, `$1${MASK}`);

  for (const { command, option } of CLIENT_OPTIONS) {
    out = out.replace(command, (segment) => segment.replace(option, (match, head, value) =>
      (head === undefined || isPlaceholder(value) || PORT_MAPPING.test(value) ? match : head + mask(value))));
  }
  out = out.replace(CURL_USER.command, (segment) => segment.replace(CURL_USER.option, (match, head, value) => {
    const colon = head === undefined ? -1 : value.indexOf(':');
    if (colon < 0) return match;
    const password = value.slice(colon + 1).replace(/\\?["']$/, '');
    return password ? head + value.slice(0, colon + 1) + MASK + value.slice(colon + 1 + password.length) : match;
  }));

  return out
    .replace(SECRET_FLAG, (match, head, privateKey, value) =>
      (isPlaceholder(value) || isProse(value) || (privateKey && isKeyPath(value)) ? match : head + mask(value)))
    .replace(JSON_FIELD, (match, head) => head + mask(match.slice(head.length)))
    .replace(ESCAPED_ASSIGNMENT, (match, head) => head + mask(match.slice(head.length)))
    .replace(EXTRA_ASSIGNMENT, (_match, head, value) => head + mask(value));
}

/**
 * `command` matches a client name and the rest of its command, `option` one
 * option inside it. Quoted arguments are skipped so their text is not parsed.
 * A line continuation may be a real one or its form in serialized text.
 */
function clientOption(names: string, flag: string, word: string): { command: RegExp; option: RegExp } {
  const argument = String.raw`(?:(?<=[\s=]|\s-[A-Za-z])(?:\\"(?:(?!\\")[^"\r\n])*\\"|"(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*')|\\(?:\r\n|\\\\(?:r\\n|[nr])|(?![nr])[\s\S]))`;
  const plain = String.raw`[^\r\n|;&"'\\]*`;
  return {
    command: new RegExp(String.raw`${START}(?:${names})(?:\.exe)?(?=\s)${plain}(?:${argument}${plain})*`, 'g'),
    option: new RegExp(
      String.raw`(?<=[\s=])(?:\\"(?:(?!\\")[^"\r\n])*\\"|"(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*')|((?:\s|\\[nr])${flag})(${word})`, 'g'),
  };
}

/** Mask a shell word and keep its quotes. */
function mask(word: string): string {
  const quote = /^\\{0,7}["']/.exec(word)?.[0] ?? '';
  const closed = quote && word.length > quote.length && word.endsWith(quote);
  return quote + MASK + (closed ? quote : '');
}

/** Not a value: <password>, the next option, "$DB_PASSWORD", $(command) or "...". */
function isPlaceholder(word: string): boolean {
  if (/^(?:\\?")?\$(?:\(|\{?[A-Z_][A-Z0-9_]*\}?(?:\\?")?$)/.test(word)) return true;
  return word.startsWith('<') || word.startsWith('-') || /^(?:[^A-Za-z0-9"'\\]{1,3}|\\+)$/.test(word);
}

function isProse(word: string): boolean {
  // Build secrets name a source instead of holding a value.
  if (/^(?:id|type|src|source)=/.test(word)) return true;
  return word.length < 24 && PROSE.has(word.replace(/^\(|[.,:;!?)]+$/g, '').toLowerCase());
}

function isKeyPath(word: string): boolean {
  const path = word.replace(/^\\?["']|\\?["']$/g, '');
  return /^(?:\.{0,2}\/|~|[A-Za-z]:\\)/.test(path) || /\.(?:pem|key|pk8|der)$/i.test(path);
}

function isBasicAuth(value: string): boolean {
  const decoded = Buffer.from(value, 'base64').toString('utf8');
  return decoded.includes(':') && !/[\u0000-\u001f\u007f\ufffd]/.test(decoded);
}
