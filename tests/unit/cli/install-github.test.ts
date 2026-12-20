import { describe, expect, it, vi } from 'vitest';
import { setupGitHubForInstall, type SetupGitHubOptions } from '../../../src/cli/commands/install-github.js';

function harness(over: Partial<SetupGitHubOptions> = {}) {
  const lines: string[] = [];
  const line = (kind: string) => (message: string) => { lines.push(`${kind}: ${message}`); };
  const confirm = vi.fn(async () => true);
  const connect = vi.fn(async () => 0);
  const options: SetupGitHubOptions = {
    isTty: true,
    spinner: { info: line('info'), warn: line('warn'), succeed: line('succeed') },
    readState: async () => 'none',
    dashboardAnswers: async () => true,
    confirm,
    connect,
    ...over,
  };
  return { run: () => setupGitHubForInstall(options), lines, confirm, connect };
}

describe('the GitHub step of pan install', () => {
  it('runs pan github connect when the user accepts', async () => {
    const h = harness();
    await h.run();
    expect(h.confirm).toHaveBeenCalledTimes(1);
    expect(h.connect).toHaveBeenCalledTimes(1);
    expect(h.lines).toEqual(['succeed: GitHub App is connected']);
  });

  it.each([
    ['without a terminal', { isTty: false }],
    ['without a running dashboard', { dashboardAnswers: async () => false }],
  ])('only prints the hint %s', async (_name, over) => {
    const h = harness(over);
    await h.run();
    expect(h.confirm).not.toHaveBeenCalled();
    expect(h.lines).toEqual(['info: Connect GitHub later with: pan github connect (after pan up)']);
  });

  it.each([
    ['--skip-github', { skip: true }, '--skip-github'],
    ['an App that is connected', { readState: async () => 'connected' as const }, 'is connected'],
    ['an App that is not installed', { readState: async () => 'created' as const }, 'pan github status'],
  ])('prints one line and asks nothing for %s', async (_name, over, text) => {
    const h = harness(over);
    await h.run();
    expect(h.confirm).not.toHaveBeenCalled();
    expect(h.lines).toHaveLength(1);
    expect(h.lines[0]).toContain(text);
  });

  it('prints the hint when the user declines', async () => {
    const h = harness({ confirm: async () => false });
    await h.run();
    expect(h.connect).not.toHaveBeenCalled();
    expect(h.lines[0]).toContain('pan github connect');
  });

  it.each([
    ['fails', async () => 1],
    ['throws', async () => { throw new Error('no browser'); }],
  ])('only warns when connect %s', async (_name, connect) => {
    const h = harness({ connect });
    await expect(h.run()).resolves.toBeUndefined();
    expect(h.lines).toHaveLength(1);
    expect(h.lines[0]).toMatch(/^warn: GitHub is not connected.*pan github connect$/);
  });
});
