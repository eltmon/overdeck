/** PAN-7963: the TypeScript control gives the shipped reader's answers and counts what it did. */
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import { CONTROL_ARM, createStats, readActivity } from './control.mjs';
import { CELLS, createScratch, HELD_OUT_SEED, SEED, T0, writeFixture } from './fixtures.mjs';
import { activityDigest, ArmHost, readEvidence } from './metrics.mjs';
import { casesFor, findCaseDifferences, OUT_OF_CONTRACT_TIMESTAMPS } from './oracle.mjs';
import { prepareCorpus } from './run.mjs';

const { manifest } = readEvidence(import.meta.dirname, 'baseline');
let scratch;
before(() => { scratch = createScratch(); });
after(() => { rmSync(scratch, { recursive: true, force: true }); });

for (const seed of [SEED, HELD_OUT_SEED]) {
  test(`every edge and random case of seed ${seed} has the oracle's answer`, async () => {
    const root = join(scratch, `cases-${seed}`);
    mkdirSync(root);
    assert.deepEqual(await findCaseDifferences(root, casesFor(seed), (query) => readActivity(query)), []);
  });

  test(`every measured cell of seed ${seed} has the stored baseline's digest`, async () => {
    const stored = [...manifest.cells, ...manifest.heldOutCells].filter((cell) => cell.seed === seed);
    for (const { id, query, bytes, records } of await prepareCorpus(scratch, seed)) {
      const stats = createStats();
      assert.equal(activityDigest(await readActivity(query, stats)), stored.find((cell) => cell.id === id).result.digest, id);
      assert.equal(stats.bytesRead, bytes);
      assert.equal(stats.linesParsed + stats.linesSkipped, records);
      assert.ok(stats.bytesDecoded < bytes);
    }
  });
}

test('the final record without a newline is read, decoded and counted', async () => {
  const record = (ms, type) => JSON.stringify({ type, message: { content: 'é' }, timestamp: new Date(T0 + ms).toISOString() });
  const lines = [record(0, 'user'), JSON.stringify({ type: 'progress' }), record(5, 'assistant')];
  const path = writeFixture(scratch, 'last/x.jsonl', lines.join('\n'));
  const stats = createStats();
  const activity = await readActivity({ path, kind: 'claude', branch: null, sinceMs: T0, untilMs: T0 + 10 }, stats);
  assert.deepEqual(activity.model, [[T0, T0 + 5]]);
  assert.equal(stats.linesParsed, 2);
  assert.equal(stats.linesSkipped, 1);
  assert.equal(stats.bytesDecoded, Buffer.byteLength(lines[0]) + Buffer.byteLength(lines[2]));
  assert.equal(stats.bytesRead, Buffer.byteLength(lines.join('\n')));
});

test('timestamps outside ISO 8601 are read like the shipped reader does', async () => {
  const root = join(scratch, 'timestamps');
  mkdirSync(root);
  const cases = OUT_OF_CONTRACT_TIMESTAMPS.map((timestamp) => ({ name: timestamp, files: { main: Buffer.from(JSON.stringify({ type: 'user', timestamp })) }, query: {} }));
  assert.deepEqual(await findCaseDifferences(root, cases, (query) => readActivity(query)), []);
});

test('as an arm it reports decoded bytes, skipped lines and throughput', async () => {
  const [cell] = await prepareCorpus(scratch, 3, [CELLS[0]]);
  const host = new ArmHost(CONTROL_ARM, scratch);
  const row = await host.batch([cell.query], { probed: true });
  await host.close();
  assert.equal(row.ok, true);
  assert.equal(row.jobs[0].digest, cell.digest);
  const { stages } = row.jobs[0];
  assert.ok(stages.bytesDecoded > 0 && stages.linesSkipped > 0 && stages.mibPerSecond > 0);
  assert.equal(typeof stages.heapChangeBytes, 'number');
});
