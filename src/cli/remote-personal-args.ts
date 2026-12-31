import { parseArgs } from 'node:util';

/** Parse the explicit remote personal CLI contract without accepting identity metadata. */
export function buildPersonalRequest(raw: string[]): Record<string, unknown> {
  if (raw[0] === 'context') return parsePersonalContext(raw.slice(1));

  const { values, positionals, tokens } = parseArgs({
    args: raw,
    allowPositionals: true,
    strict: true,
    tokens: true,
    options: {
      json: { type: 'boolean' },
      all: { type: 'boolean' },
      limit: { type: 'string' },
      id: { type: 'string' },
      scope: { type: 'string' },
      kind: { type: 'string' },
      portability: { type: 'string' },
      text: { type: 'string' },
      title: { type: 'string' },
      facts: { type: 'string' },
      tags: { type: 'string' },
      applicability: { type: 'string' },
      reason: { type: 'string' },
      supersededBy: { type: 'string' },
      'superseded-by': { type: 'string' },
      'after-archive': { type: 'string' },
    },
  });
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    const name = token.name === 'superseded-by' ? 'supersededBy' : token.name;
    if (seen.has(name)) throw new Error(`Duplicate option: ${name}`);
    seen.add(name);
  }
  const action = positionals.shift() ?? 'list';
  const creation = ['json', 'scope', 'kind', 'portability', 'text', 'title', 'facts', 'tags', 'applicability'];
  const allowed: Record<string, string[]> = {
    list: ['json', 'all', 'limit'],
    show: ['json', 'id'],
    capabilities: ['json'],
    add: [...creation, 'after-archive'],
    replace: [...creation, 'id', 'reason'],
    qualify: ['json', 'id', 'reason'],
    approve: ['json', 'id', 'reason'],
    archive: ['json', 'id', 'reason'],
    supersede: ['json', 'id', 'reason', 'supersededBy'],
  };
  if (!Object.hasOwn(allowed, action)) throw new Error(`Unsupported personal action: ${action}`);
  for (const name of seen) {
    if (!allowed[action].includes(name)) throw new Error(`Unsupported option for ${action}: ${name}`);
  }
  const string = (value: string | undefined, name: string): string | undefined => {
    if (value === undefined) return undefined;
    const trimmed = value.trim();
    if (!trimmed) throw new Error(`${name} must not be empty`);
    return trimmed;
  };
  const required = (value: string | undefined, name: string): string => {
    const result = string(value, name);
    if (result === undefined) throw new Error(`${name} is required`);
    return result;
  };
  const noPositionals = () => {
    if (positionals.length) throw new Error(`Unexpected positional argument for ${action}`);
  };
  const id = () => {
    if (positionals.length > 1 || (values.id !== undefined && positionals.length)) {
      throw new Error('Provide exactly one ID');
    }
    return required(values.id ?? positionals[0], 'id');
  };

  if (action === 'list') {
    noPositionals();
    const value = string(values.limit, 'limit');
    if (value !== undefined && !/^\d+$/.test(value)) throw new Error('Invalid limit');
    const limit = value === undefined ? 50 : Number(value);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('Limit must be between 1 and 100');
    return { action, all: !!values.all, limit };
  }
  if (action === 'show') {
    const ref = id();
    const stripped = ref.replace(/^durable:/i, '');
    if (!stripped) throw new Error('id is required');
    return { action, id: stripped, activeOnly: ref !== stripped };
  }
  if (action === 'capabilities') {
    noPositionals();
    return { action };
  }
  if (action === 'add' || action === 'replace') {
    const change = action === 'replace' ? { id: required(values.id, 'id'), reason: required(values.reason, 'reason') }
      : values['after-archive'] !== undefined ? { afterArchive: required(values['after-archive'], 'after-archive') } : {};
    if (values.text !== undefined && positionals.length) throw new Error('Provide text in exactly one form');
    const content = required(values.text ?? positionals.join(' '), 'text');
    const scope = required(values.scope, 'scope').toLowerCase();
    if (scope !== 'user') throw new Error('Only user scope is supported');
    const kind = (string(values.kind, 'kind') ?? 'semantic').toLowerCase();
    if (!['episodic', 'semantic', 'procedural'].includes(kind)) throw new Error('Invalid kind');
    const portability = (string(values.portability, 'portability') ?? 'project-bound').toLowerCase();
    if (!['project-bound', 'portable'].includes(portability)) throw new Error('Invalid portability');
    const title = string(values.title, 'title') ?? content.slice(0, 100);
    const list = (value: string | undefined, name: string) => {
      const text = string(value, name);
      return text === undefined ? [] : text.split(',').map(item => item.trim()).filter(Boolean);
    };
    const applicability = string(values.applicability, 'applicability');
    return { action, ...change, scope, kind, portability, content, title, facts: list(values.facts, 'facts'),
      tags: list(values.tags, 'tags'), ...(applicability === undefined ? {} : { applicability }) };
  }
  const memoryId = id();
  const reason = required(values.reason, 'reason');
  if (action === 'supersede') {
    const supersededBy = required(values.supersededBy ?? values['superseded-by'], 'superseded-by');
    return { action, id: memoryId, reason, supersededBy };
  }
  return { action, id: memoryId, reason };
}

function parsePersonalContext(raw: string[]): Record<string, unknown> {
  const { values, positionals, tokens } = parseArgs({
    args: raw,
    allowPositionals: true,
    strict: true,
    tokens: true,
    options: {
      task: { type: 'string' },
      'brief-json': { type: 'boolean' },
      briefJson: { type: 'boolean' },
      json: { type: 'boolean' },
      agent: { type: 'string' },
      refresh: { type: 'string' },
    },
  });
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    const name = token.name === 'brief-json' ? 'briefJson' : token.name;
    if (seen.has(name)) throw new Error(`Duplicate option: ${name}`);
    seen.add(name);
  }
  if (positionals.length > 1 || (values.task !== undefined && positionals.length)) {
    throw new Error('Provide exactly one task');
  }
  const task = (values.task ?? positionals[0])?.trim();
  if (!task) throw new Error('task is required');
  if (values.agent !== undefined && (!values.agent.trim() || values.agent.length > 128)) {
    throw new Error('Invalid agent label');
  }
  if (values.refresh !== undefined && values.refresh !== 'never') throw new Error('Only refresh never is supported');
  return { action: 'context', task };
}
