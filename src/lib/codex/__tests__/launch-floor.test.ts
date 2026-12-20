/** PAN-6891 WI-6: the Codex launch gate. Every seam is injected; nothing here runs a real Codex or a real update. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { LaunchUpdateOutcome, runLaunchUpdate } from '../../fleet/harness-auto-update.js';
import type { HarnessUpdatePlan } from '../../fleet/harness-update-plan.js';
import { CodexCliTooOldError, type CodexLaunchFloorDeps, ensureCodexSupportsModel } from '../launch-floor.js';

const FIRST = '/home/u/.local/bin/codex';
const SECOND = '/opt/npm/bin/codex';
const MODEL = 'gpt-6.3-astra';

const ownUpdate = (path: string): HarnessUpdatePlan => ({ argv: [path, 'update'], display: 'codex update', reason: null, npmPackage: null });
const homebrew: HarnessUpdatePlan = { argv: null, display: 'brew upgrade codex', reason: 'installed with Homebrew', npmPackage: null };

describe('ensureCodexSupportsModel (PAN-6891)', () => {
  let versions: Record<string, string | null>;
  let readVersion: ReturnType<typeof vi.fn<NonNullable<CodexLaunchFloorDeps['readVersion']>>>;
  let launchUpdate: ReturnType<typeof vi.fn<typeof runLaunchUpdate>>;
  let listInstalls: ReturnType<typeof vi.fn<() => Promise<string[]>>>;

  /** An update command that ends as `outcome` and leaves the first install at `after`. */
  const updateTo = (after: string, outcome: LaunchUpdateOutcome = { kind: 'ran', code: 0, output: '' }): void => {
    launchUpdate.mockImplementationOnce(async () => {
      versions[FIRST] = after;
      return outcome;
    });
  };

  const gate = (model: string | undefined, overrides: CodexLaunchFloorDeps = {}): Promise<string> =>
    ensureCodexSupportsModel(FIRST, model, listInstalls, {
      isChatGptSignIn: async () => true,
      readVersion,
      planFor: async (path) => ownUpdate(path),
      autoUpdateEnabled: async () => true,
      launchUpdate,
      ...overrides,
    });

  const refusal = async (overrides: CodexLaunchFloorDeps = {}): Promise<CodexCliTooOldError> => {
    const error = await gate(MODEL, overrides).then(() => null, (cause: unknown) => cause);
    expect(error).toBeInstanceOf(CodexCliTooOldError);
    return error as CodexCliTooOldError;
  };

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    versions = { [FIRST]: '0.157.1' };
    readVersion = vi.fn(async (path: string) => versions[path] ?? null);
    launchUpdate = vi.fn<typeof runLaunchUpdate>(async () => ({ kind: 'ran', code: 0, output: '' }));
    listInstalls = vi.fn(async () => Object.keys(versions));
  });

  it.each([
    ['no model is given', undefined, {}],
    ['the model has no floor', 'gpt-6-astra', {}],
    ['Codex signs in with an API key', MODEL, { isChatGptSignIn: async () => false }],
  ])('returns the first install and reads no version when %s', async (_label, model, overrides) => {
    await expect(gate(model, overrides)).resolves.toBe(FIRST);
    expect(readVersion).not.toHaveBeenCalled();
    expect(listInstalls).not.toHaveBeenCalled();
  });

  it('returns the first install after one version read when it is new enough (NFR-1)', async () => {
    versions[FIRST] = '0.177.1';
    await expect(gate(MODEL)).resolves.toBe(FIRST);
    expect(readVersion.mock.calls).toEqual([[FIRST, { refresh: false }]]);
    expect(listInstalls).not.toHaveBeenCalled();
  });

  it('launches a first install whose version cannot be read (D4)', async () => {
    versions[FIRST] = null;
    await expect(gate(MODEL)).resolves.toBe(FIRST);
    expect(launchUpdate).not.toHaveBeenCalled();
  });

  it('returns a second install that is new enough and runs no update', async () => {
    versions[SECOND] = '0.179.0';
    await expect(gate(MODEL)).resolves.toBe(SECOND);
    expect(launchUpdate).not.toHaveBeenCalled();
  });

  it('updates the install and returns its path', async () => {
    updateTo('0.179.0');
    await expect(gate(MODEL)).resolves.toBe(FIRST);

    expect(launchUpdate).toHaveBeenCalledTimes(1);
    const [argv, pathDir, , options] = launchUpdate.mock.calls[0]!;
    expect(argv).toEqual([FIRST, 'update']);
    expect(pathDir).toBe('/home/u/.local/bin');
    expect(options?.subject).toMatchObject({
      binary: 'codex', label: 'Codex CLI', binaryPath: FIRST, model: MODEL, minimum: '0.177.1', installed: '0.157.1',
    });
    expect(options?.subject?.current()).toBe('0.179.0');
  });

  it('updates the install that Overdeck can update and launches that one', async () => {
    versions[SECOND] = '0.160.0';
    launchUpdate.mockImplementationOnce(async () => {
      versions[SECOND] = '0.179.0';
      return { kind: 'ran', code: 0, output: '' };
    });
    await expect(gate(MODEL, { planFor: async (path) => (path === FIRST ? homebrew : ownUpdate(path)) })).resolves.toBe(SECOND);
    expect(launchUpdate.mock.calls[0]![0]).toEqual([SECOND, 'update']);
  });

  it('refuses without running anything when auto-update is off', async () => {
    const error = await refusal({ autoUpdateEnabled: async () => false });
    expect(launchUpdate).not.toHaveBeenCalled();
    expect(error).toMatchObject({ model: MODEL, installed: '0.157.1', required: '0.177.1', binaryPath: FIRST, updateCommand: `${FIRST} update` });
    expect(error.message).toContain(`${FIRST} is 0.157.1`);
    expect(error.message).toContain(`\`${FIRST} update\``);
    expect(error.message).not.toContain('npm install -g');
    expect(error.message.endsWith('No terminal session was created.')).toBe(true);
  });

  it('refuses with the Homebrew command when the install has no update Overdeck can run', async () => {
    const error = await refusal({ planFor: async () => homebrew });
    expect(launchUpdate).not.toHaveBeenCalled();
    expect(error.message).toContain('`brew upgrade codex`');
  });

  it('refuses with the reason when the update fails', async () => {
    updateTo('0.157.1', { kind: 'ran', code: 1, output: 'could not resolve host' });
    expect((await refusal()).message).toContain('Overdeck tried to update Codex CLI automatically and it failed: could not resolve host.');
  });

  it('refuses with the version left by an update that did not reach the floor', async () => {
    updateTo('0.170.0');
    const error = await refusal();
    expect(error.installed).toBe('0.170.0');
    expect(error.message).toContain('Overdeck updated Codex CLI automatically, but the launch binary still reports an older version.');
  });

  it('refuses during the cooldown after a failed update', async () => {
    launchUpdate.mockResolvedValueOnce({ kind: 'cooldown', error: 'E404', failedAt: Date.now() });
    expect((await refusal()).message).toContain("Overdeck's automatic update failed less than a minute ago and retries after 15 minutes: E404.");
  });
});
