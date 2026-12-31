import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const repoModules = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'node_modules');

const EVAL = `import { evalite } from 'evalite';
evalite('constant', {
  data: [{ input: 'in', expected: 'out' }],
  task: async () => 'out',
  scorers: [{ name: 'same', scorer: ({ output, expected }) => (output === expected ? 1 : 0) }],
});
`;
// Bun does not build better-sqlite3, the default storage (evals/README.md).
const CONFIG = `import { createInMemoryStorage } from 'evalite/in-memory-storage';
export default { storage: () => createInMemoryStorage() };
`;

/** evalite 0.19.0 brings the test runner of Vitest 4 and takes Vitest itself from our tree; CI runs no evals (PAN-4551). */
describe('evalite on the Vitest of this repository', () => {
  let project = '';

  afterEach(async () => {
    await rm(project, { recursive: true, force: true });
  });

  it('runs an eval without a model and stores its result', { timeout: 30_000 }, async () => {
    project = await mkdtemp(join(tmpdir(), 'overdeck-evalite-'));
    await mkdir(join(project, 'node_modules'));
    for (const name of ['evalite', 'vitest', 'vite']) await symlink(join(repoModules, name), join(project, 'node_modules', name), 'dir');
    await writeFile(join(project, 'constant.eval.ts'), EVAL);
    await writeFile(join(project, 'evalite.config.ts'), CONFIG);
    // Drop what the test run around us sets, so evalite behaves as on the command line.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('VITEST') && key !== 'NODE_OPTIONS'));

    const run = await new Promise<{ code: unknown; output: string }>((resolve) => {
      execFile(
        process.execPath,
        [join(repoModules, 'evalite', 'dist', 'bin.js'), 'run', '--outputPath', 'results.json'],
        { cwd: project, env },
        (error, stdout, stderr) => resolve({ code: error ? error.code : 0, output: stdout + stderr }),
      );
    });

    expect(run.code, run.output).toBe(0);
    const stored = JSON.parse(await readFile(join(project, 'results.json'), 'utf8')) as {
      evals: { status: string; results: { output: string; averageScore: number }[] }[];
    };
    expect(stored.evals).toHaveLength(1);
    expect(stored.evals[0]!.status).toBe('success');
    expect(stored.evals[0]!.results).toMatchObject([{ output: 'out', averageScore: 1 }]);
  });
});
