/**
 * PAN-6891 WI-15: the acceptance cases of the issue, through the real
 * prepareHarnessLaunch, launch gate, update plan, queue and command runner.
 * The `codex` files are shell scripts in a temporary directory; no real Codex
 * CLI, npm or dashboard is reached.
 */
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  autoUpdate: vi.fn(async () => true),
  emit: vi.fn(async (_entry: { id?: string; message: string }) => true),
}));
vi.mock('../../../../src/lib/fleet/harness-auto-update.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/fleet/harness-auto-update.js')>()),
  isHarnessAutoUpdateEnabled: mocks.autoUpdate,
}));
vi.mock('../../../../src/lib/openai-auth.js', () => ({ getOpenAIAuthStatus: async () => ({ loggedIn: true }), readCodexAuthApiKey: async () => null }));
vi.mock('../../../../src/lib/activity-logger.js', () => ({ emitActivityEntryPortable: mocks.emit }));

import { prepareHarnessLaunch } from '../../../../src/lib/harness-binary.js';

const OLD = '0.157.1';
const NEW = '0.179.0';

/** `update` writes the content of `next` as the version, or fails when there is no `next`. */
const SCRIPT = `#!/bin/sh
dir=$(dirname "$0")
case "$1" in
  --version) echo "codex-cli $(cat "$dir/version")" ;;
  update)
    echo run >> "$dir/updates"
    if [ -f "$dir/next" ]; then cat "$dir/next" > "$dir/version"; else echo "could not reach the update server" >&2; exit 1; fi ;;
esac
`;

describe('Codex launches with fake binaries (PAN-6891)', () => {
  let home: string;

  async function install(name: string, version: string, next?: string): Promise<string> {
    const dir = join(home, name);
    await mkdir(dir);
    await writeFile(join(dir, 'version'), version);
    if (next) await writeFile(join(dir, 'next'), next);
    const path = join(dir, 'codex');
    await writeFile(path, SCRIPT);
    await chmod(path, 0o755);
    return path;
  }

  const updateRuns = async (path: string): Promise<number> =>
    (await readFile(join(dirname(path), 'updates'), 'utf8').catch(() => '')).split('\n').filter(Boolean).length;

  const launch = (...paths: string[]) => prepareHarnessLaunch('codex', {
    model: 'gpt-6.3-astra',
    pathValue: paths.map((path) => dirname(path)).join(':'),
    home,
    allowLoginShell: false,
    runCommand: async () => { throw new Error('the test must not look up the npm prefix of this host'); },
  });

  const refusal = (...paths: string[]): Promise<string> =>
    launch(...paths).then(() => 'launched', (error: unknown) => (error as Error).message);

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'pan-6891-'));
    mocks.autoUpdate.mockReset().mockResolvedValue(true);
    mocks.emit.mockClear();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  it('updates a standalone install below the floor and launches it', async () => {
    const codex = await install('standalone', OLD, NEW);

    await expect(launch(codex)).resolves.toEqual({ binaryPath: codex, pathExport: `export PATH='${dirname(codex)}':"$PATH"` });

    expect(await updateRuns(codex)).toBe(1);
    const rows = mocks.emit.mock.calls.map(([entry]) => entry);
    expect(rows).toHaveLength(2);
    expect(rows[1]!.id).toBe(rows[0]!.id);
    expect(rows[1]!.message).toContain(`updated ${OLD} -> ${NEW}`);
  });

  it('refuses and names the binary and its update command when auto-update is off', async () => {
    mocks.autoUpdate.mockResolvedValue(false);
    const codex = await install('standalone', OLD, NEW);

    const message = await refusal(codex);

    expect(message).toContain(`${codex} is ${OLD}`);
    expect(message).toContain(`\`${codex} update\``);
    expect(await updateRuns(codex)).toBe(0);
  });

  it('refuses with the message of an update that fails', async () => {
    const codex = await install('standalone', OLD);

    expect(await refusal(codex)).toContain('could not reach the update server');
    expect(await updateRuns(codex)).toBe(1);
  });

  it('launches a new-enough second install and runs no update', async () => {
    const first = await install('standalone', OLD, NEW);
    const second = await install('npm', NEW);

    await expect(launch(first, second)).resolves.toMatchObject({ binaryPath: second });

    expect(await updateRuns(first)).toBe(0);
    expect(await updateRuns(second)).toBe(0);
    expect(mocks.emit).not.toHaveBeenCalled();
  });
});
