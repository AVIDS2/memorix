import * as ui from '@clack/prompts';
import { getBehaviorConfig } from '../../config/behavior.js';
import { manageLocalContext } from '../../memory/local-context.js';

type Entry = { alias: string; allowed: number; updated: string };

// This runs only in the operator CLI. The unauthenticated dashboard must
// never expose private note bodies, aliases or a write endpoint.
export async function privacyStatus(dir: string, root: string) {
  const { sessionInject, autoCleanup } = getBehaviorConfig({ projectRoot: root });
  const { enabled } = await manageLocalContext(dir, root, 'auto', 'status') as { enabled: boolean };
  const notes = await manageLocalContext(dir, root, 'list') as Entry[];
  return {
    injection: sessionInject, autoCleanup, notebook: enabled,
    privateNotes: notes.filter(n => n.alias.startsWith('~')).length,
    grantedAliases: notes.filter(n => !n.alias.startsWith('~') && n.allowed).length,
  };
}

export async function privacyPanel(dir: string, root: string, asJson: boolean) {
  const manage = (op: string, alias?: string, text?: string) => manageLocalContext(dir, root, op, alias, text);
  if (asJson || !process.stdin.isTTY || !process.stdout.isTTY) {
    console.log(JSON.stringify(await privacyStatus(dir, root), null, 2));
    return;
  }
  ui.intro('Memorix · Private memory');
  for (;;) {
    const state = await privacyStatus(dir, root);
    ui.note([
      root, 'Prompt delivery · ' + state.injection + ' (requires a supported, approved hook)',
      'Automatic notes · ' + (state.notebook ? 'allowed' : 'off') + ' · ' + state.privateNotes + ' saved',
      'Shared aliases allowed here · ' + state.grantedAliases,
      'Disabling notes preserves stored entries. This does not disable project hooks.',
    ].join('\n'), 'This checkout');
    const choice = await ui.select({ message: 'Private notes', options: [
      { value: 'exit', label: 'Done' },
      { value: 'manage', label: 'Review notes and manage access' },
      { value: 'toggle', label: state.notebook ? 'Stop recording and recalling automatic notes here' : 'Allow automatic notes here (requires auto mode)' },
    ] });
    if (ui.isCancel(choice) || choice === 'exit') break;
    if (choice === 'toggle') {
      await manage('auto', state.notebook ? 'off' : 'on');
      continue;
    }
    const notes = await manage('list') as Entry[];
    if (!notes.length) { ui.log.info('No private notes yet.'); continue; }
    const index = await ui.select({ message: 'Choose a note', options: notes.map((n,i) => ({
      value: i, label: n.alias + ' · ' + n.updated.slice(0,10), hint: n.allowed ? 'allowed here' : 'hidden here',
    })) });
    if (ui.isCancel(index)) continue;
    const { alias, allowed } = notes[index];
    const learned = alias.startsWith('~');
    const op = await ui.select({ message: alias, options: [
      { value: 'back', label: 'Back' }, { value: 'show', label: 'Reveal in this terminal' },
      ...(learned ? [{ value: 'edit', label: 'Replace this note' }] : [
        { value: allowed ? 'revoke' : 'allow', label: allowed ? 'Revoke in this checkout' : 'Allow this checkout to read this alias' },
      ]),
      { value: 'forget', label: learned ? 'Delete this note' : 'Delete alias from all checkouts' },
    ] });
    if (ui.isCancel(op) || op === 'back') continue;
    if (op === 'show') {
      const row = await manage(op, alias) as { note: string };
      ui.note(row.note.replace(/[\x00-\x1f\x7f-\x9f]/g, ''), alias);
    } else if (op === 'edit') {
      const text = await ui.text({ message: 'Replacement (never enter credentials)' });
      if (!ui.isCancel(text)) await manage(op, alias, text);
    } else if (op !== 'forget' || await ui.confirm({ message: 'Permanently delete ' + alias + '?', initialValue: false }) === true) {
      await manage(op, alias);
    }
  }
  ui.outro('Private memory closed.');
}
