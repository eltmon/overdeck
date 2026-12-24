/**
 * Write the test files of one Vitest suite and the files each file imports (PAN-7337).
 *
 * node scripts/lib/test-import-graph.mjs <suite dir> <repo root> <out.json>
 *
 * A separate process per suite, because reading the root suite takes 1.5 GB that
 * must be free again before the tests start.
 */
import { existsSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

const [suiteDir, repoRoot, outFile] = process.argv.slice(2);
process.chdir(suiteDir);
const vitestDir = dirname(createRequire(join(suiteDir, 'package.json')).resolve('vitest/package.json'));
const { createVitest } = await import(pathToFileURL(join(vitestDir, 'dist', 'node.js')).href);
const vitest = await createVitest('test', { root: suiteDir, watch: false, run: true, configLoader: 'runner' });
const specs = await vitest.globTestSpecifications();
const graph = {};
const toRepo = (file) => relative(repoRoot, file);

async function visit(project, file) {
  const key = toRepo(file);
  if (key in graph) return;
  graph[key] = [];
  // The same two lists Vitest's own `related` reads. A file Vite cannot transform has no imports here.
  const result = await project.vite.environments.ssr.transformRequest(file).catch(() => null);
  const deps = [...(result?.deps ?? []), ...(result?.dynamicDeps ?? [])];
  const imports = deps
    .filter((dep) => !dep.startsWith('.'))
    .map((dep) => (dep.startsWith('/@fs/') ? dep.slice(4) : join(project.config.root, dep)))
    .filter((path) => !path.includes('node_modules') && existsSync(path));
  // Vite keeps the text of a relative import it cannot resolve. Record the paths it may have meant,
  // so that a deleted or renamed file still leads to the tests that import it.
  const missing = deps
    .filter((dep) => dep.startsWith('.'))
    .map((dep) => join(dirname(file), dep))
    .flatMap((path) => [path, path.replace(/\.js$/, '.ts'), path.replace(/\.js$/, '.tsx'), `${path}.ts`, `${path}.tsx`]);
  graph[key] = [...imports, ...missing].map(toRepo);
  await Promise.all(imports.map((path) => visit(project, path)));
}

for (let i = 0; i < specs.length; i += 50) {
  await Promise.all(specs.slice(i, i + 50).map((spec) => visit(spec.project, spec.moduleId)));
}
writeFileSync(outFile, JSON.stringify({ tests: specs.map((spec) => toRepo(spec.moduleId)), graph }));
await vitest.close();
process.exit(0);
