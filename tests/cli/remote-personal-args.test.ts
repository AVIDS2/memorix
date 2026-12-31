import { describe, expect, it } from 'vitest';
import { buildPersonalRequest } from '../../src/cli/remote-personal-args.js';

describe('remote personal CLI arguments', () => {
  it('parses read operations without accepting identity or operation metadata', () => {
    expect(buildPersonalRequest(['capabilities', '--json'])).toEqual({ action: 'capabilities' });
    expect(buildPersonalRequest(['list'])).toEqual({ action: 'list', all: false, limit: 50 });
    expect(buildPersonalRequest(['list', '--all', '--limit', '12', '--json'])).toEqual({
      action: 'list', all: true, limit: 12,
    });
    expect(buildPersonalRequest(['show', 'durable:abc'])).toEqual({
      action: 'show', id: 'abc', activeOnly: true,
    });
    expect(buildPersonalRequest(['show', '--id', 'abc'])).toEqual({
      action: 'show', id: 'abc', activeOnly: false,
    });
  });

  it('normalizes user additions and replacements', () => {
    expect(buildPersonalRequest(['add', '--scope', 'user', '--portability', 'portable',
      '--kind', 'semantic', '--text', '  body  ', '--title', 'title', '--facts', 'a, b',
      '--tags', 'x,y', '--applicability', 'when', '--json'])).toEqual({
      action: 'add', scope: 'user', portability: 'portable', kind: 'semantic', content: 'body',
      title: 'title', facts: ['a', 'b'], tags: ['x', 'y'], applicability: 'when',
    });
    expect(buildPersonalRequest(['replace', '--id', 'abc', '--reason', 'updated',
      '--scope', 'user', '--portability', 'project-bound', '--text', 'new'])).toEqual({
      action: 'replace', id: 'abc', reason: 'updated', scope: 'user', portability: 'project-bound',
      kind: 'semantic', content: 'new', title: 'new', facts: [], tags: [],
    });
  });

  it('parses lifecycle operations', () => {
    for (const action of ['qualify', 'approve', 'archive']) {
      expect(buildPersonalRequest([action, 'abc', '--reason', 'reviewed'])).toEqual({
        action, id: 'abc', reason: 'reviewed',
      });
    }
    expect(buildPersonalRequest(['supersede', '--id', 'old', '--reason', 'updated',
      '--superseded-by', 'new'])).toEqual({
      action: 'supersede', id: 'old', reason: 'updated', supersededBy: 'new',
    });
  });

  it('accepts an archived reference only for an explicit re-add', () => {
    expect(buildPersonalRequest(['add', '--scope', 'user', '--text', 'rule', '--after-archive', 'archived']))
      .toMatchObject({ action: 'add', afterArchive: 'archived' });
    expect(() => buildPersonalRequest(['list', '--after-archive', 'archived'])).toThrow();
  });

  it('accepts brief context with an optional label and no refresh', () => {
    for (const args of [
      ['context', '完整任务', '--brief-json', '--agent', 'codex', '--refresh', 'never'],
      ['context', '--task', '完整任务', '--briefJson', '--json', '--agent', 'other-agent'],
      ['context', '完整任务'],
    ]) {
      expect(buildPersonalRequest(args)).toEqual({ action: 'context', task: '完整任务' });
    }
  });

  it('rejects unsupported, ambiguous and incomplete requests', () => {
    for (const args of [
      ['operation', '--operation-id', 'x'], ['list', '--operation-id', 'x'],
      ['add', '--scope', 'user', '--text', 'x', '--operationId', 'x'],
      ['list', '--owner', 'x'], ['list', '--source', 'x'], ['list', '--limit', '0'],
      ['list', '--limit', '101'], ['list', '--limit', '1', '--limit', '2'],
      ['show', 'abc', '--id', 'def'], ['show', 'durable:'], ['show'],
      ['add', '--scope', 'project', '--text', 'x'], ['add', '--text', 'x'],
      ['add', '--scope', 'user', '--portability', 'other', '--text', 'x'],
      ['add', '--scope', 'user', '--kind', 'other', '--text', 'x'],
      ['add', '--scope', 'user', '--text', 'x', 'y'],
      ['replace', '--scope', 'user', '--text', 'x'], ['archive', 'abc'],
      ['supersede', 'abc', '--reason', 'x'],
      ['context', 'x', '--task', 'y'], ['context', '--task', 'x', '--task', 'y'],
      ['context', 'x', '--refresh', 'always'], ['context', 'x', '--owner', 'other'],
      ['context', '--task', ' '], ['context', 'x', '--agent', ' '],
    ]) {
      expect(() => buildPersonalRequest(args), JSON.stringify(args)).toThrow();
    }
  });
});
