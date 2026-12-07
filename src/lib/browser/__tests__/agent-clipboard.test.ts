import { describe, expect, it, vi } from 'vitest';

import { BROWSER_CLIPBOARD_MAX_TEXT } from '@overdeck/contracts';

import { TAB_CLIPBOARD_NOTE, clipboard } from '../agent-clipboard.js';
import { lastClipboardText, recordClipboardText } from '../tab-clipboard.js';
import { agentCaller, observeHarness } from './agent-observe-fakes.js';

// PAN-6043 WI-10: browser_clipboard write under a user gesture, and the per-OS read rule.

function harness(options: { profileId?: string; viewers?: number; copied?: boolean; pasted?: string } = {}) {
  const evaluates: Array<Record<string, unknown>> = [];
  const cdp = {
    send: async (method: string, params?: Record<string, unknown>) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
      evaluates.push(params!);
      return { result: { value: options.copied ?? true } };
    },
  };
  const helper = {
    setContent: vi.fn(async () => undefined),
    focus: vi.fn(async () => undefined),
    keyboard: { press: vi.fn(async () => undefined) },
    inputValue: vi.fn(async () => options.pasted ?? 'from browser'),
    close: vi.fn(async () => undefined),
  };
  const newPage = vi.fn(async () => helper);
  const h = observeHarness({ ...options, tab: { cdp }, page: { context: () => ({ newPage }) } });
  return { ...h, evaluates, helper, newPage };
}

describe('clipboard', () => {
  it('writes with a user gesture, records the text and claims the tab', async () => {
    const h = harness();
    await expect(clipboard(h.rt, agentCaller(), { action: 'write', text: 'x' })).resolves.toEqual({});
    expect(h.evaluates).toHaveLength(1);
    expect(h.evaluates[0]).toMatchObject({ userGesture: true, returnByValue: true });
    expect(h.evaluates[0]!.expression).toContain('area.value = "x";');
    expect(lastClipboardText(h.tab)).toBe('x');
    expect(h.tab.control.agentId).toBe('agent-pan-1');
  });

  it('refuses a copy the page did not allow, and text over the limit', async () => {
    const refused = harness({ copied: false });
    await expect(clipboard(refused.rt, agentCaller(), { action: 'write', text: 'x' })).rejects.toMatchObject({ code: 'bad_request' });
    expect(lastClipboardText(refused.tab)).toBeNull();
    const h = harness();
    await expect(clipboard(h.rt, agentCaller(), { action: 'write', text: 'x'.repeat(BROWSER_CLIPBOARD_MAX_TEXT + 1) })).rejects.toMatchObject({
      code: 'bad_request',
    });
    expect(h.evaluates).toEqual([]);
  });

  it('reads the browser clipboard through a helper page on Linux', async () => {
    const h = harness({ pasted: 'copied by page' });
    const answer = await clipboard(h.rt, agentCaller(), { action: 'read' }, 'linux');
    expect(answer).toEqual({ text: 'copied by page', source: 'browser', untrusted: true });
    expect(h.helper.setContent).toHaveBeenCalledWith('<textarea></textarea>');
    expect(h.helper.keyboard.press).toHaveBeenCalledWith('ControlOrMeta+V');
    expect(h.helper.close).toHaveBeenCalled();
    expect(h.tab.control.agentId).toBeNull();
  });

  it("answers only the tab's record on macOS, with the note, and opens no helper page", async () => {
    const h = harness();
    recordClipboardText(h.tab, 'tab text');
    const answer = await clipboard(h.rt, agentCaller(), { action: 'read' }, 'darwin');
    expect(answer).toEqual({ text: 'tab text', source: 'tab', note: TAB_CLIPBOARD_NOTE, untrusted: true });
    expect(h.newPage).not.toHaveBeenCalled();
  });

  it('refuses an agent on a tab of another profile', async () => {
    const h = harness({ profileId: 'default', viewers: 1 });
    await expect(clipboard(h.rt, agentCaller(), { action: 'read' }, 'linux')).rejects.toMatchObject({ code: 'browser_profile_data_denied' });
    expect(h.newPage).not.toHaveBeenCalled();
  });
});
