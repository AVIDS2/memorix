/**
 * Memorix TUI entry point.
 *
 * Renders the Ink-based workbench in alternate screen buffer with full
 * resize redraw hygiene and fail-safe terminal restoration on exit/signals.
 */

import { getCliVersion } from '../version.js';

const ALT_ON = '\x1b[?1049h\x1b[2J\x1b[H\x1b[?25l';
const ALT_OFF = '\x1b[?25h\x1b[?1049l';

/**
 * Start the fullscreen Ink-based workbench.
 * All views are Ink-native. No alternate-screen exit/re-enter loop.
 */
export async function startWorkbench(): Promise<void> {
  const { render } = await import('ink');
  const React = await import('react');
  const { WorkbenchApp } = await import('./App.js');

  let restored = false;
  const restoreTerminal = () => {
    if (restored) return;
    restored = true;
    try {
      process.stdout.write(ALT_OFF);
    } catch {
      // Ignore broken stdout pipe during process teardown.
    }
  };

  const handleFatalSignal = () => {
    restoreTerminal();
    process.exit(0);
  };

  process.once('exit', restoreTerminal);
  process.once('SIGTERM', handleFatalSignal);
  process.stdout.write(ALT_ON);

  const app = React.createElement(WorkbenchApp, {
    version: getCliVersion(),
    onExitForInteractive: () => {
      // No-op: all commands are now Ink-native.
      // Kept for interface compatibility but never called.
    },
  });

  const instance = render(app, { exitOnCtrlC: false });

  try {
    await instance.waitUntilExit();
  } catch {
    // Ignore unmount-triggered exits.
  } finally {
    process.off('SIGTERM', handleFatalSignal);
    process.off('exit', restoreTerminal);
    restoreTerminal();
  }
}
