/** PAN-8319: the read of one conversation says that a provider error ended its last turn, as the list does. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

// The path helpers read OVERDECK_HOME and HOME when they load.
const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-8319-read-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);
vi.mock('../conversation-permission.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../conversation-permission.js')>()),
  readConversationPermission: vi.fn(async () => ({ pendingPermission: null, paneText: null })),
}));

const { closeOverdeckDatabase } = await import('../infra.js');
const { createConversation, getConversationByName } = await import('../conversations.js');
const { getConversationRead, resolveSessionFile } = await import('../conversation-reads.js');

const AT = '2027-01-02T10:00:00.000Z';
const record = (type: string, text: string, more: object = {}) =>
  `${JSON.stringify({ type, timestamp: AT, message: { role: type, content: [{ type: 'text', text }] }, ...more })}\n`;
const REFUSED = record('assistant', 'API Error: 500', { isApiErrorMessage: true });

async function read(name: string, number: number, transcript: string, alive: boolean): Promise<unknown> {
  createConversation({ name, tmuxSession: name, cwd: TEST_HOME, workspaceId: null, harness: 'claude-code', claudeSessionId: `7a1f0d52-0c1e-4c57-9f6e-00000000000${number}` });
  const file = (await resolveSessionFile(getConversationByName(name)!))!;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, transcript);
  const { body } = await getConversationRead(name, { resolveSessionFile, tmuxSessionExists: async () => alive });
  return (body as { providerError: unknown }).providerError;
}

afterAll(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('getConversationRead', () => {
  it('has the provider error of a live conversation and of one that has ended', async () => {
    const transcript = record('user', 'A small game') + REFUSED;
    expect(await read('live', 1, transcript, true)).toMatchObject({ message: 'API Error: 500', at: AT });
    expect(await read('ended', 2, transcript, false)).toMatchObject({ message: 'API Error: 500', at: AT });
  });

  it('has none after a later answer', async () => {
    expect(await read('well', 3, REFUSED + record('user', 'Again') + record('assistant', 'Done.'), true)).toBeNull();
  });
});
