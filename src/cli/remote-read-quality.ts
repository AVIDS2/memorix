import type { RetrievalQuality } from '../types.js';

export interface RemoteObservation {
  id: number;
  title: string;
  narrative: string;
  revision: number;
}

/** The remote snapshot advertises literal search only. Bound the work at the client. */
export async function searchRemote(
  query: string,
  quality: RetrievalQuality,
  limit: number,
  read: (query: string, limit: number) => Promise<RemoteObservation[]>,
) {
  const budget = quality === 'fast' ? limit : Math.min(50, limit * 3);
  const rows = await read(query, budget);
  const phrase = query.toLowerCase();
  const ranked = quality === 'fast' ? rows : [...rows].sort((a, b) =>
    Number(b.title.toLowerCase().includes(phrase)) - Number(a.title.toLowerCase().includes(phrase)));
  const matches = new Map(ranked.map(row => [row.id, row]));
  let requests = 1;
  if (quality === 'thorough' && matches.size < limit) {
    const words = new Set(phrase.split(/\s+/).filter(word => word.length >= 2 && word !== phrase));
    for (const word of [...words].slice(0, 3)) {
      const page = await read(word, budget);
      requests++;
      for (const row of page) if (!matches.has(row.id)) matches.set(row.id, row);
    }
  }
  return {
    entries: [...matches.values()].slice(0, limit),
    retrieval: { quality, backend: 'remote-literal', requests, vectorUsed: false },
  };
}
