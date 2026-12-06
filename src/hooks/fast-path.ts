/** Antigravity's pre-tool gate only needs an allow response; it records no memory. */
export function isAntigravityAllowOnlyEvent(agent: string | undefined, event: string): boolean {
  return agent === 'antigravity' && event === 'PreToolUse';
}
