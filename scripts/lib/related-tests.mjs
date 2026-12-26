/**
 * Order the tests that a change can break, nearest first (PAN-7337).
 *
 * graph: { [file]: string[] } — the files each file imports, repo-root-relative.
 * A test's rank is the smallest neighbourhood it belongs to: for each changed file,
 * how many tests are at most as many import steps away as this test. So the only test
 * of a leaf module ranks before one of the 1,300 tests that reach a shared module.
 * A changed file's own test (same name, imports it directly) has rank 0.
 * Changed tests come first and are never cut by `limit`.
 */
const stem = (file) => file.split('/').pop().replace(/(\.slow)?(\.(test|spec))?\.[a-z]+$/, '');

export function selectRelatedTests({ graph, tests, changed, limit }) {
  const testSet = new Set(tests);
  const importers = new Map();
  for (const [file, imports] of Object.entries(graph)) {
    for (const imported of new Set(imports)) {
      if (!importers.has(imported)) importers.set(imported, []);
      importers.get(imported).push(file);
    }
  }
  const rank = new Map();
  for (const start of changed) {
    const seen = new Set([start]);
    let ring = [start];
    let reached = 0;
    for (const file of importers.get(start) ?? []) {
      if (testSet.has(file) && stem(file) === stem(start)) rank.set(file, 0);
    }
    while (ring.length > 0) {
      const testsInRing = ring.filter((file) => testSet.has(file));
      reached += testsInRing.length;
      for (const test of testsInRing) rank.set(test, Math.min(rank.get(test) ?? Infinity, reached));
      const next = [];
      for (const file of ring) {
        for (const importer of importers.get(file) ?? []) {
          if (seen.has(importer)) continue;
          seen.add(importer);
          next.push(importer);
        }
      }
      ring = next;
    }
  }
  const changedTests = changed.filter((file) => testSet.has(file)).sort();
  const nearest = [...rank.keys()]
    .filter((test) => !changedTests.includes(test))
    .sort((a, b) => rank.get(a) - rank.get(b) || (a < b ? -1 : 1));
  const selected = [...changedTests, ...nearest.slice(0, Math.max(0, limit - changedTests.length))];
  return { selected, changedTests: changedTests.length, related: rank.size };
}
