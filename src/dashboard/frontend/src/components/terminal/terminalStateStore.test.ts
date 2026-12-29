import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// PAN-7815: a browser that ran zustand 4 keeps its open terminals under zustand 5.
describe('saved terminal state', () => {
  beforeEach(() => { vi.resetModules(); });
  afterEach(() => { localStorage.clear(); });

  it('reads an entry that zustand 4.5.7 wrote', async () => {
    const thread = {
      terminalOpen: true, terminalHeight: 333, terminalIds: ['default', 'logs'], runningTerminalIds: ['logs'], activeTerminalId: 'logs',
      terminalGroups: [{ id: 'group-default', terminalIds: ['default', 'logs'] }], activeTerminalGroupId: 'group-default',
    };
    localStorage.setItem('overdeck:terminal-state:v1', JSON.stringify({ state: { terminalStateByThreadId: { 'conv-a': thread } }, version: 1 }));

    const { useTerminalStateStore } = await import('./terminalStateStore');

    expect(useTerminalStateStore.getState().terminalStateByThreadId).toEqual({ 'conv-a': thread });
  });
});
