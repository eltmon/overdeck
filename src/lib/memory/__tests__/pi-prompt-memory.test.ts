import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MemoryIdentity } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { withPiMemory } from '../pi-prompt-memory.js';

const mocks = { inject: vi.fn(), knowledge: vi.fn() };
const load = async () => ({ injectPromptTimeMemory: mocks.inject, loadSessionKnowledge: mocks.knowledge });

const identity: MemoryIdentity = {
  projectId: 'demo', workspaceId: 'main', issueId: 'PAN-1', runId: 'conv-pi', sessionId: 'conv-pi', agentRole: 'work', agentHarness: 'pi',
};
const originalHome = process.env.OVERDECK_HOME;
let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-pi-memory-'));
  process.env.OVERDECK_HOME = home;
  mocks.inject.mockReset().mockResolvedValue({ status: 'injected', context: 'MEMORY' });
  mocks.knowledge.mockReset().mockResolvedValue('INDEX');
});

afterEach(async () => {
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  await rm(home, { recursive: true, force: true });
});

describe('withPiMemory (PAN-7461)', () => {
  it('gives a conversation the knowledge index with its first prompt only', async () => {
    expect(await withPiMemory(load, 'hi', identity, true))
      .toBe('MEMORY\n\n<overdeck-knowledge-index>\nINDEX\n</overdeck-knowledge-index>\n\n---\n\nhi');
    expect(await withPiMemory(load, 'hi', identity, true)).toBe('MEMORY\n\n---\n\nhi');
  });

  it('gives an agent memory without the index, which its spawn prompt had', async () => {
    expect(await withPiMemory(load, 'hi', identity, false)).toBe('MEMORY\n\n---\n\nhi');
    expect(mocks.knowledge).not.toHaveBeenCalled();
  });

  it('returns the prompt when there is nothing to add or memory fails', async () => {
    mocks.inject.mockResolvedValueOnce({ status: 'skipped', context: '' });
    expect(await withPiMemory(load, 'hi', identity, true)).toBe('hi');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.inject.mockRejectedValueOnce(new Error('down'));
    expect(await withPiMemory(load, 'hi', identity, true)).toBe('hi');
    expect(await withPiMemory(async () => { throw new Error('module is gone'); }, 'hi', identity, true)).toBe('hi');
    vi.restoreAllMocks();
  });
});
