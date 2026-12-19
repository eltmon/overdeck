/** PAN-6708 WI-22: the inert bridge, queue and terminal of a timelapse hub, and its stream label. */
import type { TerminalPayload } from '@overdeck/contracts';
import { describe, expect, it, vi } from 'vitest';

import type { TimelapseBridgeDeps } from '../timelapse-bridge.js';
import { productionTimelapsePeerHubDeps } from '../timelapse-share.js';

function bridgeDeps(title: TimelapseBridgeDeps['title']): TimelapseBridgeDeps {
  return { get: vi.fn(), exportData: vi.fn(), title };
}

describe('productionTimelapsePeerHubDeps', () => {
  it('has an inert conversation bridge that sends nothing', async () => {
    const deps = productionTimelapsePeerHubDeps('project:alpha', bridgeDeps(async () => 'Timelapse · Alpha'));
    const send = vi.fn();
    const detach = await deps.bridge.attach({ send });
    expect(send).not.toHaveBeenCalled();
    expect(() => detach()).not.toThrow();
    expect(() => deps.bridge.expectAuthor('x', { login: 'a', avatarUrl: 'https://a' })()).not.toThrow();
  });

  it('has an inert terminal that answers terminal_not_found', async () => {
    const deps = productionTimelapsePeerHubDeps('project:alpha', bridgeDeps(async () => 'Timelapse · Alpha'));
    const payloads: TerminalPayload[] = [];
    await deps.terminal.attach({ send: (payload) => payloads.push(payload) });
    expect(payloads).toEqual([{ kind: 'unavailable', reason: 'terminal_not_found' }]);
  });

  it('has an inert queue: never working, every delivery refused', async () => {
    const deps = productionTimelapsePeerHubDeps('project:alpha', bridgeDeps(async () => 'Timelapse · Alpha'));
    await expect(deps.queue.activity()).resolves.toEqual({ working: false, lastMessageId: null });
    await expect(deps.queue.deliver('run it')).rejects.toThrow('timelapse shares take no prompts');
  });

  it('labels the stream with the title, or the target id when the title fails', async () => {
    const title = vi.fn(async () => 'Timelapse · Alpha');
    await expect(productionTimelapsePeerHubDeps('project:alpha', bridgeDeps(title)).streamLabel()).resolves.toBe('Timelapse · Alpha');
    expect(title).toHaveBeenCalledWith({ kind: 'project', projectKey: 'alpha' });
    const failing = bridgeDeps(async () => {
      throw new Error('no project');
    });
    await expect(productionTimelapsePeerHubDeps('workspace:ws-1', failing).streamLabel()).resolves.toBe('workspace:ws-1');
  });

  it('carries a timelapse source', () => {
    const deps = productionTimelapsePeerHubDeps('project:alpha', bridgeDeps(async () => 'Timelapse · Alpha'));
    expect(deps.timelapse).toBeDefined();
  });
});
