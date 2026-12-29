/**
 * PAN-7471: a real Vitest start, with the repo's config and admission global
 * setup, counts the slots that the config sets. Only a real start shows it:
 * the failure needs Vite's module runner and `fsModuleCache`.
 */
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const fixtureConfig = join(repoRoot, 'tests', 'fixtures', 'gate-admission-start', 'vitest.config.ts');
const vitestBin = join(repoRoot, 'node_modules', 'vitest', 'vitest.mjs');
const GiB = 1024 ** 3;

/** Without these the nested run admits itself as a standalone run does. */
function standaloneEnv(overdeckHome: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const dropped = ['CI', 'GITHUB_ACTIONS', 'NODE_OPTIONS', 'OVERDECK_GATE_ADMITTED', 'OVERDECK_GATE_ADMISSION'];
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('VITEST') && !dropped.includes(key)) env[key] = value;
  }
  env['OVERDECK_HOME'] = overdeckHome;
  return env;
}

describe('quality-gate admission in a real Vitest start (PAN-7471)', () => {
  let overdeckHome: string;
  let child: ReturnType<typeof spawn> | undefined;

  beforeEach(async () => {
    // A home of its own, so the nested run never joins the machine's live queue.
    overdeckHome = await mkdtemp(join(tmpdir(), 'gate-admission-start-'));
  });

  afterEach(async () => {
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    child = undefined;
    await rm(overdeckHome, { recursive: true, force: true });
  });

  async function startVitest(env: NodeJS.ProcessEnv = standaloneEnv(overdeckHome)): Promise<{ output: string; probe: unknown }> {
    child = spawn(process.execPath, [vitestBin, 'run', '--config', fixtureConfig], {
      cwd: repoRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks: Buffer[] = [];
    child.stdout!.on('data', (chunk) => chunks.push(chunk));
    child.stderr!.on('data', (chunk) => chunks.push(chunk));
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child!.once('error', reject);
      child!.once('close', (code) => resolve(code));
    });
    const output = Buffer.concat(chunks).toString('utf8');
    expect(exitCode, output).toBe(0);
    const line = /^\[gate-settings-probe\] (.*)$/m.exec(output)?.[1];
    return { output, probe: line ? JSON.parse(line) : undefined };
  }

  async function gateLog(): Promise<Array<{ gate: string; slots?: number[] }>> {
    const root = join(overdeckHome, 'verification-workers', 'admission');
    const files = (await readdir(root)).filter((name) => name.endsWith('.jsonl'));
    const lines = await Promise.all(files.map(async (name) => (await readFile(join(root, name), 'utf8')).trim().split('\n')));
    return lines.flat().map((line) => JSON.parse(line));
  }

  it('counts the slots, CPU bypass and reserves that config.yaml sets', async () => {
    // Low reserves keep the nested run from waiting for memory.
    await writeFile(join(overdeckHome, 'config.yaml'), [
      'resources:',
      '  quality_gate_slots: 6',
      '  quality_gate_cpu_bypass_minutes: 7',
      '  governor_soft_reserve_gb: 1',
      '  governor_hard_reserve_gb: 0.5',
      '',
    ].join('\n'));

    const { probe } = await startVitest();

    expect(probe).toEqual({
      settings: expect.objectContaining({ slots: 6, cpuBypassMs: 7 * 60_000, softReserveBytes: GiB, hardReserveBytes: GiB / 2 }),
    });
    expect(await gateLog()).toEqual([expect.objectContaining({ gate: 'vitest', slots: [6] })]);
  }, 60_000);

  it('names the YAML position of a malformed config.yaml, not a TypeError', async () => {
    await writeFile(join(overdeckHome, 'config.yaml'), 'resources: {\n');

    const { output, probe } = await startVitest({ ...standaloneEnv(overdeckHome), OVERDECK_GATE_ADMISSION: '0' });

    expect(probe).toEqual({ settings: expect.anything(), error: expect.stringMatching(/line \d+/) });
    expect(output).not.toContain('TypeError');
  }, 60_000);
});
