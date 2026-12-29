/** One batch per process. Only audited summaries and operator notes cross the SDK boundary. */
import { createMemoryClient } from '#memory-sdk';
import { createHash } from 'node:crypto';

const hash = text => createHash('sha256').update(text).digest('hex');
const fingerprint = s => hash(JSON.stringify(s));
const comparable = s => ['unfinished', 'score-without-contact', 'inconsistent-stages'].includes(s.finding);

async function replay(client, { episodes, history: prior = [], profile, review, note, retire }) {
  // Re-read source summaries on each replay. Missing/changed recordings never authorize reuse.
  const scope = 'robot-replay/' + profile + '/';
  const rows = new Map((await client.getAll())
    .filter(o => o.topicKey?.startsWith(scope) && o.status === 'active')
    .map(o => [o.topicKey, o]));
  const history = new Map();
  const result = [];
  let inserted = 0;
  let edited = false;
  for (const [index, s] of [...prior, ...episodes].entries()) {
    const historical = index < prior.length;
    const id = fingerprint(s);
    const key = scope + 'case/' + id;
    let obs = rows.get(key);
    // An archive can only corroborate an existing observation in this scope.
    if (historical && !obs) continue;
    if (!obs) {
      ({ observation: obs } = await client.store({
        entityName: 'robot-replay-' + profile,
        type: 'discovery', source: 'manual', topicKey: key,
        title: s.episode + ' · ' + s.finding,
        narrative: s.task + ' recorded ' + s.score + '/100, ' + s.contactSteps +
          ' confirmed contact steps. First final score at step ' + s.firstFinalScore +
          '. Pending stages: ' + (s.pending.join(', ') || 'none') + '. Offline evidence only.',
        facts: [s.fingerprint, s.rules, s.started, s.ended, s.cameraDigest ?? "no-image-digest"],
      }));
      inserted++;
    }
    const lessonKey = scope + 'review/' + id;
    let lesson = rows.get(lessonKey);
    if (!historical && review === s.episode) {
      if (!comparable(s)) throw new Error('Only a diagnostic finding can carry a review');
      if (lesson?.narrative !== note) {
        ({ observation: lesson } = await client.store({
          entityName: 'robot-replay-' + profile, type: 'decision', source: 'manual',
          title: 'Review ' + s.episode, narrative: note, topicKey: lessonKey,
          facts: [s.fingerprint, s.rules],
        }));
      }
      edited = true;
    }
    if (!historical && retire === s.episode) {
      if (!lesson) throw new Error('No active review for this source and profile');
      const r = await client.resolve([lesson.id]);
      if (r.notFound.length) throw new Error('Cannot retire review');
      lesson = undefined;
      edited = true;
    }

    const entry = { observationId: obs.id };
    if (comparable(s)) {
      const signature = JSON.stringify([s.task, s.rules, s.finding, s.pending]);
      const previous = history.get(signature) ?? [];
      // Wall clocks on the recorder have second resolution. Reject overlaps and ties.
      const eligible = previous.filter(p => Date.parse(p.ended) + 1000 <= Date.parse(s.started));
      const last = eligible.at(-1);
      if (last) entry.previous = { episode: last.episode, observationId: last.observationId };
      const reviewed = eligible.findLast(p => p.review);
      if (reviewed) entry.review = reviewed.review;
      const current = { episode: s.episode, observationId: obs.id, ended: s.ended };
      if (lesson?.status === 'active' && lesson.facts.includes(s.fingerprint) &&
          lesson.facts.includes(s.rules)) {
        current.review = { episode: s.episode, id: lesson.id, note: lesson.narrative };
        entry.ownReviewId = lesson.id;
        entry.ownNote = lesson.narrative;
      }
      previous.push(current);
      history.set(signature, previous);
    }
    if (!historical) result.push(entry);
  }
  if ((review || retire) && !edited) throw new Error('Unknown source episode');
  return { scope: client.projectId, profile, inserted, result };
}

let request = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) request += chunk;
const input = JSON.parse(request);
const client = await createMemoryClient({
  dataDir: input.directory, deviceId: input.device, environmentId: input.environment, silent: true,
});
try {
  process.stdout.write(JSON.stringify(await replay(client, input)));
} finally {
  await client.close();
}
