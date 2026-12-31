import { describe, expect, it } from 'vitest';
import { containsCredential, sanitizeCredentials } from '../../src/memory/secret-filter.js';

// Invented values. Token shapes are assembled here so that no complete one is in the file.
const V = 'made-up-value';
const fill = (prefix: string, length: number) => prefix + 'Ab1'.repeat(length).slice(0, length);
const basic = Buffer.from(`demo:${V}`).toString('base64');
const pem = (label: string, body = `${fill('', 64)}\n${fill('', 40)}`) =>
  `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----`;

const masked: Array<[string, string, string]> = [
  ['mysql attached password', `mysql -u root -p${V} shop`, 'mysql -u root -p[REDACTED] shop'],
  ['mysqldump quoted password', `mysqldump -uroot -p'two words; more' shop > a.sql`, `mysqldump -uroot -p'[REDACTED]' shop > a.sql`],
  ['mysql inside a container', `docker exec db mysql -uroot -p${V}`, 'docker exec db mysql -uroot -p[REDACTED]'],
  ['mysql in a quoted command', `bash -c "mysql -p${V} shop" && ls`, 'bash -c "mysql -p[REDACTED] shop" && ls'],
  ['mysql after a line continuation', `mysql \\\n  -u root \\\n  -p${V}`, 'mysql \\\n  -u root \\\n  -p[REDACTED]'],
  ['second mysql after a quoted one', `ssh db "mysql -uroot" ; mysql -p${V} "x"`, 'ssh db "mysql -uroot" ; mysql -p[REDACTED] "x"'],
  ['mongosh password', `mongosh -u root -p ${V} shop`, 'mongosh -u root -p [REDACTED] shop'],
  ['redis-cli password', `redis-cli -h cache -a ${V} ping`, 'redis-cli -h cache -a [REDACTED] ping'],
  ['sqlcmd password', `sqlcmd -S db -P ${V} -Q x`, 'sqlcmd -S db -P [REDACTED] -Q x'],
  ['--password with a space', `tool --password ${V} --verbose`, 'tool --password [REDACTED] --verbose'],
  ['short --password', 'tool --password abc run', 'tool --password [REDACTED] run'],
  ['quoted --password', 'tool --password "two words" run', 'tool --password "[REDACTED]" run'],
  ['nested quotes', `bash -c "tool --password \\"${V}\\" run"`, 'bash -c "tool --password \\"[REDACTED]\\" run"'],
  ['nested quotes for mysql', `bash -c "mysql -p\\"${V}\\" shop"`, 'bash -c "mysql -p\\"[REDACTED]\\" shop"'],
  ['cut off quoted --password', `tool --password "${V}`, 'tool --password "[REDACTED]'],
  ['flag after a flag without a value', `tool --password --token ${V}`, 'tool --password --token [REDACTED]'],
  ['prefixed password flag', `tool --db-password ${V}`, 'tool --db-password [REDACTED]'],
  ['--token', `tool --token ${V} list`, 'tool --token [REDACTED] list'],
  ['--auth-token', `tool --auth-token ${V}`, 'tool --auth-token [REDACTED]'],
  ['--secret', `tool --secret ${V}`, 'tool --secret [REDACTED]'],
  ['--client-secret', `tool --client-secret ${V}`, 'tool --client-secret [REDACTED]'],
  ['--api-key', `tool --api-key ${V}`, 'tool --api-key [REDACTED]'],
  ['--secret-access-key', `tool --secret-access-key ${V}`, 'tool --secret-access-key [REDACTED]'],
  ['--passphrase', `gpg --batch --passphrase ${V} -d a`, 'gpg --batch --passphrase [REDACTED] -d a'],
  ['argument array', `["tool", "--password", "${V}"]`, '["tool", "--password", "[REDACTED]"]'],
  ['openssl pass:', `openssl rsa -passin pass:${V} -in a`, 'openssl rsa -passin pass:[REDACTED] -in a'],
  ['curl -u', `curl -u demo:${V} https://example.com`, 'curl -u demo:[REDACTED] https://example.com'],
  ['curl -su quoted', `curl -su "demo:${V}" https://example.com`, 'curl -su "demo:[REDACTED]" https://example.com'],
  ['curl --user=', `curl --user=demo:${V} https://example.com`, 'curl --user=demo:[REDACTED] https://example.com'],
  ['Authorization Basic', `-H "Authorization: Basic ${basic}"`, '-H "Authorization: Basic [REDACTED]"'],
  ['lowercase bearer header', `-H 'authorization: bearer ${fill('', 24)}'`, `-H 'authorization: bearer [REDACTED]'`],
  ['token: Bearer', `token: Bearer ${fill('', 24)}`, 'token: [REDACTED] [REDACTED]'],
  ['URL password', `postgres://demo:${V}@db.example.com:5432/shop`, 'postgres://demo:[REDACTED]@db.example.com:5432/shop'],
  ['URL password without user', `redis://:${V}@cache.example.com/0`, 'redis://:[REDACTED]@cache.example.com/0'],
  ['URL password with an at sign', 'https://demo:a@b@example.com/x', 'https://demo:[REDACTED]@example.com/x'],
  ['JSON field', `curl -d '{"password": "${V}"}'`, `curl -d '{"password": "[REDACTED]"}'`],
  ['escaped JSON field', `{\\"api_key\\":\\"${V}\\"}`, '{\\"api_key\\":\\"[REDACTED]\\"}'],
  ['escaped assignment', `PASSWORD=\\"${V}\\"`, 'PASSWORD=\\"[REDACTED]\\"'],
  ['_PASS variable', `DB_PASS=${V} ./run`, 'DB_PASS=[REDACTED] ./run'],
  ['aws configure', `aws configure set aws_secret_access_key ${fill('', 40)}`, 'aws configure set aws_secret_access_key [REDACTED]'],
  ['PEM block', `a ${pem('RSA PRIVATE KEY')} b`, 'a -----BEGIN RSA PRIVATE KEY-----[REDACTED]-----END RSA PRIVATE KEY----- b'],
  ['PEM block with headers', pem('EC PRIVATE KEY', `Proc-Type: 4,ENCRYPTED\n\n${fill('', 64)}`), '-----BEGIN EC PRIVATE KEY-----[REDACTED]-----END EC PRIVATE KEY-----'],
  ['cut off PEM block', `-----BEGIN PRIVATE KEY-----\n${fill('', 64)}\n${fill('', 9)}`, '-----BEGIN PRIVATE KEY-----[REDACTED]'],
  ...([
    ['AWS key id', 'AKIA' + 'EXAMPLE'.repeat(3).slice(0, 16)],
    ['AWS temporary key id', 'ASIA' + 'EXAMPLE'.repeat(3).slice(0, 16)],
    ['GitHub user token', fill('ghu' + '_', 36)],
    ['GitHub refresh token', fill('ghr' + '_', 36)],
    ['GitLab token', fill('glpat' + '-', 20)],
    ['Slack bot token', fill('xoxb' + '-', 30)],
    ['Slack app token', fill('xapp' + '-1-', 30)],
    ['Google API key', fill('AI' + 'za', 35)],
    ['Google access token', fill('ya29' + '.', 40)],
    ['npm token', fill('npm' + '_', 36)],
    ['Stripe key', fill('sk' + '_test_', 24)],
    ['sk- key with underscore', fill('sk' + '-proj-a_', 40)],
  ].map(([name, token]) => [name, `use ${token} now`, 'use [REDACTED] now'] as [string, string, string])),
];

const untouched = [
  'the password must be at least 8 characters long',
  'Reset your password, then rotate the token and the client secret.',
  'The --password flag is deprecated; use --token instead.',
  'Pass --password to log in, or --api-key if you have one.',
  'usage: tool --password <value> --token <token>',
  'The --api-key flag is optional, but --api-key requires a model.',
  'tool --password "$DB_PASSWORD" --token ${API_TOKEN}',
  'tool --password $(pass show db)',
  'count === 1 ? "token" : "tokens"',
  'docker login --password-stdin registry.example.com',
  'tool --password-file ./secrets/db.txt',
  'psql --no-password shop',
  'docker build --secret id=npmrc,src=.npmrc .',
  'generate --max-tokens 4096 --pad-token 0',
  'ansible --private-key ~/.ssh/deploy_key all',
  'serve -p 8080',
  'mkdir -p dir/mysql',
  'docker run -p 80:80 nginx',
  'docker run --name mysql -p3306:3306 mysql:8',
  'docker run --name mongo -p 127.0.0.1:27017:27017 mongo:7',
  'ssh -p 22 user@example.com',
  'psql -p5432 -U demo shop',
  'mysql -u root -p shop',
  'run "mysql -u root -p" and "ls"',
  'mysql -e "select a -price from t"',
  'curl -u demo https://example.com:8443/a',
  'sort -u names:all',
  'https://example.com:8443/a?b=c#d',
  'https://demo@example.com/repo.git',
  'http://localhost:3000/@scope/pkg',
  'git clone git@github.com:org/repo.git',
  'git clone ssh://git@github.com:22/org/repo.git',
  '0022566feb9f1ccd114f880541927c0e304c6cb8',
  'src/memory/secret-filter.ts:42:7',
  '/usr/local/share/token/password/readme.md',
  'Authorization: Basic authentication is not supported',
  'The file starts with -----BEGIN PRIVATE KEY----- and ends with -----END PRIVATE KEY-----.',
  '-----BEGIN PUBLIC KEY-----\nQUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=\n-----END PUBLIC KEY-----',
  'npm_config_registry=https://registry.example.com',
];

describe('command line credentials', () => {
  it.each(masked)('masks %s', (_name, input, expected) => {
    expect(sanitizeCredentials(input)).toBe(expected);
    expect(sanitizeCredentials(expected)).toBe(expected);
  });

  it.each(untouched)('leaves %j alone', (input) => {
    expect(containsCredential(input)).toBe(false);
  });

  it('keeps serialized JSON valid and masks the same values in it', () => {
    for (const [name, input] of masked) {
      const row = { command: input, prompt: `first\n${input}`, next: 'mysql -u root -p', cwd: 'a' };
      const parsed = JSON.parse(sanitizeCredentials(JSON.stringify(row)));
      expect(JSON.stringify(parsed), name).not.toContain(V);
      expect(parsed.next, name).toBe(row.next);
      expect(parsed.cwd, name).toBe('a');
    }
    for (const input of untouched) {
      expect(JSON.parse(sanitizeCredentials(JSON.stringify({ input }))).input).toBe(input);
    }
  });

  it('is idempotent for combinations of credentials', () => {
    const inputs = [...masked.map(([, input]) => input), ...untouched];
    const joints = [' ', '\n', '=', '"'];
    inputs.forEach((a, i) => inputs.forEach((b, j) => {
      const once = sanitizeCredentials(a + joints[(i + j) % joints.length] + b);
      if (sanitizeCredentials(once) !== once) expect(sanitizeCredentials(once)).toBe(once);
    }));
  }, 60_000);

  it.each([
    'mysql ', 'mysql -p', 'mysql "', `mysql '`, 'curl -u a', 'curl -u a:', '--password ', '--password "', '--a-', '-a',
    '://', '://a:', ':', '@', '-----BEGIN PRIVATE KEY-----', '-----BEGIN ', '-', 'A', 'a ', ' ', '\\', '\\"', '"', `'`,
    'authorization: basic ', '"password": "', 'password=\\"', 'xoxb-', 'AKIA', 'sk-',
  ])('handles 1 MB of repeated %j quickly', (part) => {
    const text = part.repeat(Math.ceil(1_000_000 / part.length));
    const started = performance.now();
    sanitizeCredentials(text);
    // Linear scans take well below a second; quadratic ones take minutes.
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
