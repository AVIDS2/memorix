import type { Observation, ObservationReader } from '../types.js';
import { getDatabase } from '../store/sqlite-db.js';
import { rowToObs } from '../store/sqlite-store.js';
import { filterContextPage, MemoryFeedbackStore } from './feedback.js';
import { buildPagedGraphContextPacket, type GraphContextPacket } from './graph-context.js';
import { filterReadableObservations } from './visibility.js';

/** One project and one SQLite snapshot for the full overview, without a search index. */
export async function readProjectGraphContext(input: {
  projectId: string;
  rootPath: string;
  dataDir: string;
  reader?: ObservationReader;
  query: string;
  limit?: number;
}): Promise<GraphContextPacket> {
  const { projectId, rootPath, dataDir, reader, query, limit } = input;
  if (!projectId || !rootPath || !dataDir || (reader?.projectId && reader.projectId !== projectId)) {
    throw new Error('Graph context requires a matching project and workspace.');
  }
  const feedback = new MemoryFeedbackStore();
  await feedback.init(dataDir);
  const db = getDatabase(dataDir);
  const project = { id: projectId, rootPath };
  const referenceTime = new Date();
  const page = db.prepare(`
    SELECT * FROM observations
    WHERE projectId = ? AND status = 'active' AND supersededBy IS NULL AND id > ?
    ORDER BY id LIMIT 256
  `);
  function* pages() {
    let afterId = 0;
    while (true) {
      const rows: Observation[] = page.all(projectId, afterId).map(rowToObs);
      const visible = reader ? filterReadableObservations(rows, reader)
        : rows.filter(row => (row.visibility ?? 'project') === 'project');
      const eligible = filterContextPage(visible, project, feedback, referenceTime.getTime());
      if (eligible.length) yield eligible;
      if (rows.length < 256) return;
      afterId = rows[rows.length - 1].id;
    }
  }
  return db.transaction(() => buildPagedGraphContextPacket(pages, { projectId, query, limit, referenceTime }))();
}
