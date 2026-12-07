import { BROWSER_AGENT_ERROR_STATUS, BROWSER_NATIVE_UNSUPPORTED_COPY } from '@overdeck/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { clipboard } from '../../agent-clipboard.js';
import { BrowserAgentError } from '../../agent-refs.js';
import { beginRecording } from '../../captures/tab-recording.js';
import { helperPageFor, setNativeScratchPage } from '../native-unsupported.js';

// PAN-6050 WI-24 (D-8): helper pages and unsupported features of native desktop tabs.

afterEach(() => setNativeScratchPage(null));

const tab = (render: 'desktop' | 'server') => {
  const newPage = vi.fn(async () => ({ own: true }));
  return { render, page: { context: () => ({ newPage }) }, newPage };
};

describe('helper pages (D-8)', () => {
  it('gives a streamed tab a page of its own context', async () => {
    const streamed = tab('server');
    expect(await helperPageFor(streamed as never)).toEqual({ own: true });
  });

  it("runs a native tab's recording encoder on the engine's scratch page (ac1)", async () => {
    const native = tab('desktop');
    const scratch = { evaluate: vi.fn(async () => { throw new Error('encoder stops here'); }), close: vi.fn(async () => undefined) };
    setNativeScratchPage(async () => scratch as never);
    await expect(
      beginRecording({ ...native, cdp: { send: vi.fn() }, closing: false } as never, {
        by: 'user',
        owner: 'operator',
        frameRate: 30,
        showInput: false,
        partPath: '/dev/null',
        maxBytes: 1,
        now: 0,
        append: async () => undefined,
      } as never),
    ).rejects.toThrow('encoder stops here');
    expect(scratch.evaluate).toHaveBeenCalled();
    expect(native.newPage).not.toHaveBeenCalled();
  });

  it('fails with the D-8 sentence when the engine is not installed (ac2)', async () => {
    setNativeScratchPage(async () => {
      throw new Error('driver_missing');
    });
    const failure = await helperPageFor(tab('desktop') as never).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(BrowserAgentError);
    expect(failure).toMatchObject({ code: 'browser_native_unsupported', message: BROWSER_NATIVE_UNSUPPORTED_COPY.recordingNeedsEngine });
  });
});

describe('agent clipboard on a native tab (ac3)', () => {
  it('answers 409 browser_native_unsupported', async () => {
    const native = tab('desktop');
    const rt = {
      browser: {
        resolveTarget: async () => ({ tabId: 't1', owner: { kind: 'issue', issueId: 'PAN-1' }, profileId: 'default' }),
        runRead: async (_target: unknown, work: (tab: unknown) => Promise<unknown>) => work(native),
        runMutation: async (_caller: unknown, _target: unknown, work: (tab: unknown) => Promise<unknown>) => work(native),
      },
    };
    const caller = { kind: 'agent', agentId: 'agent-pan-1', issueId: 'PAN-1' };
    for (const input of [{ action: 'read' }, { action: 'write', text: 'x' }] as const) {
      const failure = await clipboard(rt as never, caller as never, input as never, 'linux').catch((error: unknown) => error);
      expect(failure).toMatchObject({ code: 'browser_native_unsupported', message: BROWSER_NATIVE_UNSUPPORTED_COPY.clipboard });
    }
    expect(BROWSER_AGENT_ERROR_STATUS.browser_native_unsupported).toBe(409);
  });
});
