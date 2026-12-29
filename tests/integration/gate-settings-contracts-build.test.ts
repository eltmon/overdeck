/**
 * PAN-7471: a `tsx` check counts the configured slots whatever state the
 * worktree's `@overdeck/contracts` build is in. A temporary tsconfig maps the
 * package to a stand-in build, so the installed package is never touched.
 */
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const acquireScript = join(repoRoot, 'tests', 'fixtures', 'gate-admission-start', 'acquire.ts');
const tsxLoader = join(repoRoot, 'node_modules', 'tsx', 'dist', 'loader.mjs');

/** A build that is older than its source lacks the exports the source now imports. */
const OLD_BUILD = 'export const OLD = 1;\n';

const BUILDS = [
  // A path that does not exist: with no mapping target tsx would take the installed package.
  { state: 'missing', content: "export * from './gone.mjs';\n" },
  { state: 'old', content: OLD_BUILD },
  { state: 'replaced during the read', content: '', replacement: OLD_BUILD },
];

describe('quality-gate slots with a contracts build in any state (PAN-7471)', () => {
  let dir: string;
  let child: ReturnType<typeof spawn> | undefined;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'gate-contracts-build-'));
    // Low reserves keep the child from waiting for memory.
    await writeFile(join(dir, 'config.yaml'), [
      'resources:',
      '  quality_gate_slots: 6',
      '  governor_soft_reserve_gb: 1',
      '  governor_hard_reserve_gb: 0.5',
      '',
    ].join('\n'));
  });

  afterEach(async () => {
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    child = undefined;
    await rm(dir, { recursive: true, force: true });
  });

  it.each(BUILDS)('counts 6 slots with a contracts build that is $state', async ({ content, replacement }) => {
    const standIn = join(dir, 'stand-in.mjs');
    await writeFile(standIn, content);
    await writeFile(join(dir, 'tsconfig.json'), JSON.stringify({
      extends: join(repoRoot, 'tsconfig.json'),
      compilerOptions: { baseUrl: '.', paths: { '@overdeck/contracts': ['./stand-in.mjs'] } },
    }));
    const env: NodeJS.ProcessEnv = {};
    const dropped = ['CI', 'GITHUB_ACTIONS', 'NODE_OPTIONS', 'OVERDECK_GATE_ADMITTED', 'OVERDECK_GATE_ADMISSION'];
    for (const [key, value] of Object.entries(process.env)) {
      if (!key.startsWith('VITEST') && !dropped.includes(key)) env[key] = value;
    }
    env['OVERDECK_HOME'] = dir;
    env['TSX_TSCONFIG_PATH'] = join(dir, 'tsconfig.json');

    child = spawn(process.execPath, ['--import', tsxLoader, acquireScript], { cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    child.stdout!.on('data', (chunk) => chunks.push(chunk));
    child.stderr!.on('data', (chunk) => chunks.push(chunk));
    const closed = new Promise<number | null>((resolve, reject) => {
      child!.once('error', reject);
      child!.once('close', (code) => resolve(code));
    });
    if (replacement !== undefined) await writeFile(standIn, replacement);
    const exitCode = await closed;

    const output = Buffer.concat(chunks).toString('utf8');
    expect(exitCode, output).toBe(0);
    expect(/^\[gate-settings-slots\] (\d+)$/m.exec(output)?.[1], output).toBe('6');
  }, 60_000);
});
