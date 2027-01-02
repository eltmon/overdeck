import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ManagedToolDeps, ManagedToolResult } from '../../../lib/managed-tools/install.js';
import { setupOllamaForInstall } from '../install-ollama.js';

const SETTINGS = 'Settings → Providers → Ollama';

function makeSpinner() {
  return {
    text: '',
    info: vi.fn(),
    warn: vi.fn(),
    start: vi.fn(),
    succeed: vi.fn(),
  };
}

function allMessages(spinner: ReturnType<typeof makeSpinner>): string {
  return [spinner.info, spinner.warn, spinner.start, spinner.succeed]
    .flatMap((fn) => fn.mock.calls.map((call) => String(call[0])))
    .join('\n');
}

describe('setupOllamaForInstall', () => {
  let spinner: ReturnType<typeof makeSpinner>;
  const downloadSize = async () => 0;
  let detectInstalled: ReturnType<typeof vi.fn>;
  let confirmPull: ReturnType<typeof vi.fn>;
  let pullModel: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    spinner = makeSpinner();
    detectInstalled = vi.fn(async () => true);
    confirmPull = vi.fn(async () => true);
    pullModel = vi.fn();
  });

  it('does nothing but say so when --skip-ollama is passed', async () => {
    await setupOllamaForInstall({
      skip: true,
      spinner,
      downloadSize,
      isTty: true,
      detectInstalled,
      confirmPull,
      pullModel,
    });

    expect(spinner.info).toHaveBeenCalledWith(expect.stringContaining('--skip-ollama'));
    expect(detectInstalled).not.toHaveBeenCalled();
    expect(pullModel).not.toHaveBeenCalled();
  });

  it('pulls gemma4:12b when an operator on a TTY confirms', async () => {
    await setupOllamaForInstall({
      spinner,
      downloadSize,
      isTty: true,
      detectInstalled,
      confirmPull,
      pullModel,
    });

    expect(confirmPull).toHaveBeenCalledWith('gemma4:12b');
    expect(pullModel).toHaveBeenCalledWith('gemma4:12b');
    expect(spinner.succeed).toHaveBeenCalledWith('Pulled gemma4:12b');
  });

  it('never tells the operator the model works as an agent', async () => {
    // PAN-1641: the live E2E got zero tool calls out of gemma4:12b, so no install
    // surface may call it recommended for agent work. This has to stay in step with
    // configuration/local-models.mdx and sync-sources/skills/pan-install/SKILL.md.
    await setupOllamaForInstall({
      spinner, downloadSize, isTty: false, detectInstalled, confirmPull, pullModel,
    });
    await setupOllamaForInstall({
      spinner, downloadSize, isTty: true, detectInstalled, confirmPull, pullModel,
    });

    const said = allMessages(spinner).toLowerCase();
    expect(said).not.toContain('recommended local agent model');
    expect(said).toContain('experiment');
  });

  it('does not pull when the operator declines', async () => {
    confirmPull.mockResolvedValue(false);

    await setupOllamaForInstall({
      spinner,
      downloadSize,
      isTty: true,
      detectInstalled,
      confirmPull,
      pullModel,
    });

    expect(pullModel).not.toHaveBeenCalled();
    expect(allMessages(spinner)).toContain('ollama pull gemma4:12b');
    expect(allMessages(spinner)).toContain(SETTINGS);
  });

  it('never prompts without a TTY; it says how to get one instead', async () => {
    await setupOllamaForInstall({
      spinner,
      downloadSize,
      isTty: false,
      detectInstalled,
      confirmPull,
      pullModel,
    });

    expect(confirmPull).not.toHaveBeenCalled();
    expect(pullModel).not.toHaveBeenCalled();
    expect(spinner.info).toHaveBeenCalledWith(expect.stringContaining('ollama pull gemma4:12b'));
  });

  it('treats a failed pull as a warning, not an install failure', async () => {
    pullModel.mockImplementation(() => { throw new Error('network down'); });

    await expect(setupOllamaForInstall({
      spinner,
      downloadSize,
      isTty: true,
      detectInstalled,
      confirmPull,
      pullModel,
    })).resolves.toBeUndefined();

    expect(spinner.warn).toHaveBeenCalledWith(expect.stringContaining('Could not pull gemma4:12b'));
  });
});

describe('setupOllamaForInstall without a good Ollama', () => {
  const SIZE = 1_757_318_934;
  const INSTALLED: ManagedToolResult = { status: 'installed', path: '/od/tools/bin/ollama', message: 'Ollama 0.40.26 is installed.' };
  let spinner: ReturnType<typeof makeSpinner>;
  const confirmInstall = vi.fn<(bytes: number) => Promise<boolean>>();
  const installOllama = vi.fn<(deps: Pick<ManagedToolDeps, 'onProgress'>) => Promise<ManagedToolResult>>();
  const confirmPull = vi.fn<(model: string) => Promise<boolean>>();
  const pullModel = vi.fn<(model: string) => Promise<void>>();
  const setup = (over: Partial<Parameters<typeof setupOllamaForInstall>[0]> = {}) => setupOllamaForInstall({
    spinner, isTty: true, downloadSize: async () => SIZE, detectInstalled: async () => false,
    confirmInstall, installOllama, confirmPull, pullModel, ...over,
  });

  beforeEach(() => {
    vi.resetAllMocks();
    spinner = makeSpinner();
    confirmInstall.mockResolvedValue(true);
    installOllama.mockResolvedValue(INSTALLED);
    confirmPull.mockResolvedValue(false);
  });

  it('a yes downloads it, shows how far it is, and goes on with the question about the model', async () => {
    const texts: string[] = [];
    installOllama.mockImplementation(async ({ onProgress }) => {
      for (const received of [SIZE * 0.425, SIZE]) {
        onProgress?.(received, SIZE);
        texts.push(spinner.text);
      }
      return INSTALLED;
    });
    await setup();
    expect(confirmInstall).toHaveBeenCalledWith(SIZE);
    expect(texts).toEqual(['Downloading Ollama: 42 %', 'Unpacking Ollama...']);
    expect(spinner.succeed).toHaveBeenCalledWith(INSTALLED.message);
    expect(confirmPull).toHaveBeenCalledWith('gemma4:12b');
  });

  it('a no installs nothing', async () => {
    confirmInstall.mockResolvedValue(false);
    await setup();
    expect(installOllama).not.toHaveBeenCalled();
    expect(confirmPull).not.toHaveBeenCalled();
    expect(allMessages(spinner)).toBe(`Skipped Ollama. You can install it later in ${SETTINGS}.`);
  });

  it('without a terminal nothing is downloaded', async () => {
    await setup({ isTty: false });
    expect(confirmInstall).not.toHaveBeenCalled();
    expect(installOllama).not.toHaveBeenCalled();
    expect(allMessages(spinner)).toBe(`Skipped Ollama. You can install it later in ${SETTINGS}.`);
  });

  it('a failed download warns and goes on', async () => {
    installOllama.mockResolvedValue({ status: 'failed', message: 'Overdeck could not get Ollama 0.40.26: fetch failed', error: new Error('fetch failed') });
    await expect(setup()).resolves.toBeUndefined();
    expect(spinner.warn).toHaveBeenCalledWith(`Overdeck could not get Ollama 0.40.26: fetch failed. You can try again in ${SETTINGS}.`);
    expect(confirmPull).not.toHaveBeenCalled();
  });

  it('links a copy that is not on the PATH without a question', async () => {
    await setup({ downloadSize: async () => 0 });
    expect(confirmInstall).not.toHaveBeenCalled();
    expect(installOllama).toHaveBeenCalledOnce();
    expect(confirmPull).toHaveBeenCalledOnce();
  });

  it('says that there is no build for this computer', async () => {
    const message = 'Overdeck has no Ollama build for linux-riscv64.';
    installOllama.mockResolvedValue({ status: 'unsupported', message });
    await setup({ downloadSize: async () => 0 });
    expect(allMessages(spinner)).toBe(message);
  });
});
