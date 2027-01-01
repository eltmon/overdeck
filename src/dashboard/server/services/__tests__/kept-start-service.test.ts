/** PAN-8169 WI-3: the start driver in the dashboard server, and the create door that wakes it. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useTestHome } from '../../../../lib/overdeck/__tests__/kept-start-harness.js';

const emitOnly = vi.fn();
vi.mock('../../event-store.js', () => ({ getEventStore: () => ({ emitOnly }) }));
vi.mock('../../../../lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/projects.js')>()),
  listProjectsAsync: async () => [],
}));

const { closeOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
const { getConversationByName, listConversations } = await import('../../../../lib/overdeck/conversations.js');
const { listScheduledMessages } = await import('../../../../lib/overdeck/conversation-scheduled-messages.js');
const { handleConversationCreate } = await import('../../../../lib/overdeck/conversation-runtime.js');
const { wakeKeptStart } = await import('../../../../lib/overdeck/kept-start.js');
const { prepareKeptText, startKeptStartService, stopKeptStartService } = await import('../kept-start-service.js');

let home: string;
let restore: () => void;
const fakeDriver = () => ({ wake: vi.fn(), start: vi.fn(), stop: vi.fn() });

beforeEach(() => {
  emitOnly.mockClear();
  closeOverdeckDatabase();
  ({ home, restore } = useTestHome());
});

afterEach(() => {
  stopKeptStartService();
  closeOverdeckDatabase();
  restore();
});

describe('the service', () => {
  it('hands wakes to the driver until it stops', () => {
    const driver = fakeDriver();
    startKeptStartService({ driver, isPeer: false });
    expect(driver.start).toHaveBeenCalledTimes(1);
    wakeKeptStart('fresh', { retry: true });
    expect(driver.wake).toHaveBeenCalledExactlyOnceWith('fresh', { retry: true });
    stopKeptStartService();
    wakeKeptStart('fresh');
    expect(driver.wake).toHaveBeenCalledTimes(1);
    expect(driver.stop).toHaveBeenCalledTimes(1);
  });

  it('takes over nothing on a second dashboard, but starts what is created there', () => {
    const driver = fakeDriver();
    startKeptStartService({ driver, isPeer: true });
    expect(driver.start).not.toHaveBeenCalled();
    wakeKeptStart('fresh');
    expect(driver.wake).toHaveBeenCalledTimes(1);
  });
});

describe('POST /api/conversations', () => {
  it('stores the message, wakes the driver, and answers with what the conversation waits for', async () => {
    const driver = fakeDriver();
    startKeptStartService({ driver, isPeer: false });
    const response = await handleConversationCreate(
      { message: 'fix the login page', model: 'claude-opus-5-6', harness: 'claude-code' },
      { generateAiTitle: async () => undefined, startOrigin: { startedBy: 'operator' } },
    );
    expect(response.status).toBe(201);
    const [conv] = listConversations();
    expect(conv).toMatchObject({ awaitingStart: 'waiting', status: 'active', spawnError: null });
    expect(listScheduledMessages(conv!.name)).toMatchObject([{ text: 'fix the login page', status: 'pending', resetSource: 'start' }]);
    expect(driver.wake).toHaveBeenCalledExactlyOnceWith(conv!.name, {});
    const body = JSON.parse(new TextDecoder().decode((response.body as unknown as { body: Uint8Array }).body)) as Record<string, unknown>;
    expect(body).toMatchObject({ name: conv!.name, sessionAlive: false, startWait: { state: 'starting', line: 'Starting', action: null } });
  });
});

describe('prepareKeptText', () => {
  async function conversation(harness: 'claude-code' | 'codex') {
    const { createConversation } = await import('../../../../lib/overdeck/conversations.js');
    createConversation({ name: 'fresh', tmuxSession: 'conv-fresh', cwd: home, harness, model: harness === 'codex' ? 'gpt-5.5' : 'claude-opus-5-6' });
    return getConversationByName('fresh')!;
  }
  function attachment(): string {
    const dir = join(home, 'conversation-attachments', 'fresh');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'a.png'), 'bytes');
    return join(dir, 'a.png');
  }

  it.each(['claude-code', 'codex'] as const)('changes a text that has its form already no more (%s)', async (harness) => {
    const conv = await conversation(harness);
    for (const text of ['plain text\nline two', `@${attachment()}\nwhat is this?`, '/unknown-command now']) {
      const once = await prepareKeptText(conv, text);
      expect(await prepareKeptText(conv, once)).toBe(once);
      expect(once).toContain(text.split('\n').at(-1));
    }
  });

  it('leaves plain text byte for byte', async () => {
    const text = 'plain text\n\n  line  two ';
    expect(await prepareKeptText(await conversation('claude-code'), text)).toBe(text);
  });
});
