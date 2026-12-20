import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..', '..');
const fixtureRoot = join(repoRoot, 'tests', 'fixtures', 'vitest-worker-crash');
const vitestBin = join(repoRoot, 'node_modules', 'vitest', 'vitest.mjs');

function stripAnsi(value: string): string {
  return value.replace(/\x1b\[[0-9;]*m/g, '');
}

interface NestedRunResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly summary: string;
}

describe('unfinished-files reporter against a real nested Vitest run (PAN-6932)', () => {
  let cacheDir: string | undefined;
  let summaryPath: string | undefined;
  let child: ReturnType<typeof spawn> | undefined;

  afterEach(async () => {
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    child = undefined;
    if (cacheDir) await rm(cacheDir, { recursive: true, force: true });
    cacheDir = undefined;
    summaryPath = undefined;
  });

  async function runNested(): Promise<NestedRunResult> {
    cacheDir = await mkdtemp(join(tmpdir(), 'overdeck-vitest-worker-crash-cache-'));
    // Put the summary file inside cacheDir so afterEach's one rm cleans up
    // both, rather than leaking a second temp directory per run (PAN-6932 review).
    summaryPath = join(cacheDir, 'summary.md');

    // Drop the parent's own Vitest/CI env so the nested run behaves like a
    // standalone invocation, not a worker of the run executing this test.
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (key.startsWith('VITEST') || key === 'GITHUB_ACTIONS' || key === 'NODE_OPTIONS') continue;
      env[key] = value;
    }
    env['OVERDECK_WORKER_CRASH_FIXTURE_CACHE_DIR'] = cacheDir;
    env['GITHUB_STEP_SUMMARY'] = summaryPath;
    // The reporter is loaded only when CI/OVERDECK_TEST_HEADROOM gate the
    // root project's own reporters; the fixture config lists it directly,
    // so neither flag is needed here — but set CI so any stray dependency
    // on it fails the same way it would on the real runner.
    env['CI'] = 'true';

    child = spawn(
      process.execPath,
      [vitestBin, 'run', '--configLoader', 'runner', '--config', join(fixtureRoot, 'vitest.config.mjs')],
      { cwd: fixtureRoot, env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout!.on('data', (chunk) => out.push(chunk));
    child.stderr!.on('data', (chunk) => err.push(chunk));
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child!.once('error', reject);
      child!.once('close', (code) => resolve(code));
    });

    const stdout = stripAnsi(Buffer.concat(out).toString('utf8'));
    const summary = await readFile(summaryPath, 'utf8').catch(() => '');
    if (exitCode !== 0 && exitCode !== 1) {
      throw new Error(`nested vitest exited ${exitCode}\nstdout:\n${stdout}\nstderr:\n${Buffer.concat(err).toString('utf8')}`);
    }
    return { exitCode, stdout, summary };
  }

  it(
    'names both dead fixtures and their signals, in the stdout block and the job summary, without the passing one',
    async () => {
      const { exitCode, stdout, summary } = await runNested();

      // Proves the fixtures were discovered and passes.fixture.ts actually
      // ran — the total in parentheses is not asserted, since Vitest leaves
      // a file that was never queued out of it.
      expect(stdout).toMatch(/Test Files\s+1 passed/);
      expect(exitCode).not.toBe(0);

      const begin = stdout.indexOf('[unfinished-files:begin]');
      const end = stdout.indexOf('[unfinished-files:end]');
      expect(begin).toBeGreaterThanOrEqual(0);
      expect(end).toBeGreaterThan(begin);
      const block = stdout.slice(begin, end);

      for (const text of [block, summary]) {
        expect(text).toContain('dies.fixture.ts');
        expect(text).toContain('early.fixture.ts');
        expect(text).toContain('SIGTERM');
        expect(text).toContain('SIGKILL');
        expect(text).not.toContain('passes.fixture.ts');
        // Exactly the two workers this fixture run kills — never the third,
        // passing worker, which Vitest stops itself (killed: true).
        const exitRows = text.match(/^\| \d+ \| [^|]* \| SIG\w+ \|$/gm) ?? [];
        expect(exitRows).toHaveLength(2);
      }
    },
    30_000,
  );
});
