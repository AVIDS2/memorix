/** Accept MemCode receipts only in their exact project. Legacy bare IDs stay valid. */
export function observationIdFromRef(projectId: string, ref: string): string {
  if (!ref.startsWith('obs:')) return ref;
  const match = /^obs:([1-9]\d*)@(.+)$/u.exec(ref);
  if (!match || match[2] !== projectId || !Number.isSafeInteger(Number(match[1]))) {
    throw new Error('Invalid observation receipt for this project.');
  }
  return match[1];
}
