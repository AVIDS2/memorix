// Opt-in. Use a real host executable, synthetic data and a loopback model.
// Usage: node scripts/verify-native-recall.mjs gemini-cli /path/to/bundle/gemini.js
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [, , agent, executable] = process.argv;
// WorkBuddy contract mode exercises its files with the CodeBuddy CLI only.
const contract = agent === 'workbuddy-contract';
const globalGemini = agent === 'gemini-cli' && process.argv.includes('--global');
const buddy = agent === 'codebuddy' || contract;
assert.ok(['claude', 'gemini-cli', 'qwen'].includes(agent) || buddy, 'Unsupported test host');
assert.ok(executable, 'Pass an executable or Node entrypoint, not a shell wrapper');
const host = realpathSync(executable);
assert.doesNotMatch(host, /\.(cmd|ps1|bat)$/i);
const cli = fileURLToPath(new URL('../dist/cli/', import.meta.url));
const node = process.execPath;
const parent = realpathSync(tmpdir());
const home = mkdtempSync(join(parent, 'memorix-native-'));
const cwd = join(home, 'test'), bin = join(home, 'bin');
const win = process.platform === 'win32';
const { SystemRoot, ComSpec, PATHEXT, ProgramFiles, WINDIR } = process.env;
const env = {
  SystemRoot, ComSpec, PATHEXT, ProgramFiles, WINDIR,
  PATH: bin + (win ? ';' : ':') + process.env.PATH,
  HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
  XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, XDG_CACHE_HOME: home,
  TMP: home, TEMP: home, TMPDIR: home, MEMORIX_USER_ID: 'demo',
  MEMORIX_DATA_DIR: join(home, '.memorix', 'data'), MEMORIX_AUTO_UPDATE: 'off',
  CLAUDE_CONFIG_DIR: join(home, '.claude'), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  DISABLE_AUTOUPDATER: '1', GEMINI_CLI_NO_RESTART: 'true', NO_PROXY: '127.0.0.1',
};
const facts = [];
let openSkill = false;
const server = createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const api = req.url.split('?')[0];
  const json = data => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
  if (!/\/(messages|chat\/completions)$|:streamGenerateContent$/.test(api)) {
    return json({ data: [], input_tokens: 10, totalTokens: 10 });
  }
  // Count only actual model turns. A helper request or successful exit is insufficient.
  if (raw.includes('Lab N3') || raw.includes('## Tool Router')) facts.push({
    expanded: raw.includes('## Tool Router') && raw.includes('Respect memory opt-outs.'),
    recalled: raw.includes('192.0.2.41'),
    skills: ['memory', 'reasoning', 'sessions', 'troubleshooting', 'orchestrate', 'git-memory', 'mini-skills']
      .every(name => raw.includes('memorix-' + name)),
  });
  const { model, tools = [] } = JSON.parse(raw);
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const data = value => res.write('data: ' + JSON.stringify(value) + '\n\n');
  if (agent === 'gemini-cli') {
    // Non-interactive Gemini advertises the skill location and a file reader.
    const reader = tools.flatMap(t => t.functionDeclarations ?? []).find(t => t.name === 'read_file');
    if (openSkill && reader && raw.includes('memorix-memory')) {
      openSkill = false;
      const key = reader.parameters?.properties?.path ? 'path' : 'file_path';
      const file = join(cwd, '.gemini', 'skills', 'memorix-memory', 'SKILL.md');
      data({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: reader.name, args: { [key]: file } } }] }, finishReason: 'STOP' }] });
      return res.end();
    }
    data({ candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] });
  } else if (agent === 'claude') {
    const event = (type, values) => { res.write('event: ' + type + '\n'); data({ type, ...values }); };
    event('message_start', { message: { id: 'msg_demo', type: 'message', role: 'assistant', model,
      content: [], usage: { input_tokens: 10, output_tokens: 1 } } });
    event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'ok' } });
    event('content_block_stop', { index: 0 });
    event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } });
    event('message_stop', {});
  } else {
    const chunk = { id: 'chatcmpl-test', object: 'chat.completion.chunk', model, created: 1750000000 };
    if (openSkill && buddy && tools.some(t => t.function?.name === 'Skill')) {
      openSkill = false;
      const call = { index: 0, id: 'call_test', type: 'function',
        function: { name: 'Skill', arguments: JSON.stringify({ skill: 'memorix-memory' }) } };
      data({ ...chunk, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [call] }, finish_reason: null }] });
      data({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
      return res.end('data: [DONE]\n\n');
    }
    data({ ...chunk, choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }] });
    data({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
    res.write('data: [DONE]\n\n');
  }
  res.end();
});

function run(file, args, input) {
  const result = spawnSync(node, [join(cli, file + '.js'), ...args], {
    cwd, env, input, timeout: 60000, windowsHide: true, encoding: 'utf8',
  });
  assert.equal(result.status, 0, String(result.error || result.stderr));
}
try {
  for (const dir of [join(cwd, '.git'), bin, join(home, '.memorix')]) mkdirSync(dir, { recursive: true });
  for (const [name, file] of [['memorix', 'index'], ['memorix-hook', 'hook']]) {
    const entry = join(cli, file + '.js');
    const shellPath = s => "'" + s.replaceAll('\\', '/').replaceAll("'", "'\\''") + "'";
    writeFileSync(join(bin, name), '#!/bin/sh\nexec ' + shellPath(node) + ' ' + shellPath(entry) + ' "$@"\n', { mode: 0o700 });
    if (win) writeFileSync(join(bin, name + '.cmd'), '@echo off\r\n"' + node + '" "' + entry + '" %*\r\n');
  }
  // Register the same CodeBuddy binary used for the subsequent turns. Local
  // installations are often outside PATH, and a global CLI may be a different version.
  if (agent === 'codebuddy') {
    const js = /\.[cm]?js$/i.test(host) || /[\\/]bin[\\/]codebuddy$/.test(host);
    env.MX_TEST_HOST = host;
    env.MX_TEST_NODE = node;
    if (win) {
      const prefix = js ? '"%MX_TEST_NODE%" ' : '';
      writeFileSync(join(bin, 'codebuddy.cmd'), '@echo off\r\n' + prefix + '"%MX_TEST_HOST%" %*\r\n');
    } else {
      const prefix = js ? '"$MX_TEST_NODE" ' : '';
      writeFileSync(join(bin, 'codebuddy'), '#!/bin/sh\nexec ' + prefix + '"$MX_TEST_HOST" "$@"\n', { mode: 0o700 });
    }
  }
  const globalSetup = agent === 'qwen' || agent === 'codebuddy' || globalGemini;
  if (!globalSetup) writeFileSync(join(home, '.memorix/config.toml'), '[memory]\ninject = "auto"\n');
  run('index', ['setup', '--agent', contract ? 'workbuddy' : agent, ...(globalSetup ? ['--global'] : [])]);
  if (contract) {
    // This disposable CLI fixture checks the skill format only. Desktop discovery needs a real task.
    assert.ok(!existsSync(join(cwd, '.codebuddy', 'skills')));
    cpSync(join(cwd, '.workbuddy', 'skills'), join(cwd, '.codebuddy', 'skills'), { recursive: true });
  }
  run('index', ['memory', 'local', 'auto', 'on']);
  const seed = 'Lab N3 的 IP 是 192.0.2.41';
  if (agent !== 'claude') run('hook', ['--agent', 'codex'], JSON.stringify({
    hook_event_name: 'UserPromptSubmit', session_id: crypto.randomUUID(), cwd, prompt: seed,
  }));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + server.address().port;
  Object.assign(env, {
    GOOGLE_GEMINI_BASE_URL: url, GEMINI_API_KEY: 'local-test-only',
    CODEBUDDY_BASE_URL: url, CODEBUDDY_API_KEY: 'local-test-only',
    ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: 'local-test-only',
    OPENAI_BASE_URL: url + '/v1', OPENAI_API_KEY: 'local-test-only',
  });
  if (agent === 'gemini-cli') {
    const dir = join(home, '.gemini'), settings = join(globalGemini ? home : cwd, '.gemini', 'settings.json');
    mkdirSync(dir, { recursive: true });
    const config = JSON.parse(readFileSync(settings, 'utf8'));
    assert.ok(config.mcpServers.memorix && config.hooks.BeforeAgent);
    assert.ok(!existsSync(join(dir, 'extensions/memorix')));
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ ...(globalGemini ? config : {}),
      security: { auth: { selectedType: 'gemini-api-key' } } }));
    const folder = win ? cwd.toLowerCase().replaceAll('\\', '/') : cwd;
    writeFileSync(join(dir, 'trustedFolders.json'), JSON.stringify({ [folder]: 'TRUST_FOLDER' }));
  }
  async function turn(prompt) {
    facts.length = 0;
    const flags = agent === 'claude' ? ['--no-session-persistence', '--max-turns', '1']
      : contract ? ['--mcp-config', '.workbuddy/mcp.json']
      : buddy ? []
      : agent === 'qwen' ? ['--auth-type', 'openai', '--openai-base-url', url + '/v1', '--model', 'qwen3-coder-plus']
      : ['-m', 'gemini-2.5-flash'];
    const js = /\.[cm]?js$/i.test(host) || (buddy && /[\\/]bin[\\/]codebuddy$/.test(host));
    const proc = spawn(js ? node : host, [...(js ? [host] : []), ...flags, '-p', prompt],
      { cwd, env, stdio: 'ignore', windowsHide: true, timeout: 90000 });
    const code = await new Promise((ok, fail) => { proc.once('error', fail); proc.once('close', ok); });
    assert.equal(code, 0, agent + ' failed to complete the turn');
    if (!prompt.startsWith('/')) assert.ok(facts.some(x => x.skills), agent + ' did not deliver all seven skill descriptors');
  }
  if (agent === 'claude') await turn(seed);
  const ask = 'Lab N3 的地址是什么？';
  await turn(ask);
  assert.ok(facts.every(x => !x.expanded), 'full skill was loaded on an ordinary request');
  if (contract) assert.ok(facts.every(x => !x.recalled), 'unexpected private recall via project files');
  else assert.ok(facts.some(x => x.skills && x.recalled), 'missing recall');
  await turn('这次别用记忆，' + ask);
  assert.ok(facts.every(x => !x.recalled), 'declined memory sent to model');
  if (globalGemini) {
    console.log('Gemini global PASS: seven Skills discovered, recall and refusal. Workspace file access tested in project mode only.');
  } else {
    openSkill = true;
    await turn(agent === 'claude' || agent === 'qwen' ? '/memorix-memory Lab N3' : 'Open the memorix-memory skill for Lab N3');
    assert.ok(facts.some(x => x.expanded), agent + ' did not load the requested Skill body');
    console.log(agent, contract ? 'PASS: CodeBuddy CLI read seven copied Skills, opened one, no private recall (format check only)'
      : 'PASS: real host, seven Skills discovered, one opened, recall and refusal');
  }
} finally {
  server.close();
  if (dirname(home) === parent && realpathSync(home) === home) {
    rmSync(home, { recursive: true, force: true, maxRetries: 4 });
  }
}
