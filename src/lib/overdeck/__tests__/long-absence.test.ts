/** PAN-8326 WI-2: when Overdeck was last used, and when Home offers the simple view after a long time away. */
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eventually } from '../../../../tests/helpers/eventually.js';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-8326-absence-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);

const { listAgents } = vi.hoisted(() => ({ listAgents: vi.fn() }));
vi.mock('../../agents/agent-state-read.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agents/agent-state-read.js')>()),
  listAgentStatesAsync: listAgents,
}));

const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../infra.js');
const { createConversation } = await import('../conversations.js');
const { isLongAbsence, LONG_ABSENCE_MS, newestActivityMs, noteNewMessage, readActivityAtStart, readNewestActivityMs } = await import('../long-absence.js');

const DAY = 86_400_000;
const NOW = Date.parse('2027-01-01T10:00:00.000Z');
const ago = (days: number, from = NOW): number => from - days * DAY;

/** A conversation that began then, with a transcript whose last record is from `lastDays` days ago. */
function conversation(name: string, beganDays: number, lastDays = beganDays, touchedMs = ago(lastDays)): void {
  createConversation({ name, tmuxSession: `conv-${name}`, cwd: TEST_HOME, harness: 'claude-code' });
  getOverdeckDatabase().prepare('UPDATE conversations SET created_at = ? WHERE name = ?').run(ago(beganDays), name);
  transcript(name, ago(lastDays), touchedMs);
}
function transcript(name: string, lastMs: number, touchedMs = lastMs): void {
  const path = join(TEST_HOME, `${name}.jsonl`);
  writeFileSync(path, `${JSON.stringify({ type: 'user', uuid: 'u1', timestamp: new Date(lastMs).toISOString(), message: { role: 'user', content: 'Hello' } })}\n`);
  utimesSync(path, touchedMs / 1000, touchedMs / 1000);
}
const resolve = vi.fn(async ({ name }: { name: string }): Promise<string | null> => join(TEST_HOME, `${name}.jsonl`));
const start = () => readActivityAtStart(resolve);
const offers = (choiceMs: number | null = null): boolean => isLongAbsence({ lastActivityMs: newestActivityMs(), choiceMs, nowMs: Date.now() });
beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  listAgents.mockReset().mockResolvedValue([]);
  resolve.mockClear();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  getOverdeckDatabase().prepare('DELETE FROM conversation_files').run();
  getOverdeckDatabase().prepare('DELETE FROM conversations').run();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
afterAll(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('isLongAbsence', () => {
  it.each<[string, number | null, number | null, boolean]>([
    ['59 days', ago(59), null, false],
    ['a moment less than 60 days', ago(60) + 1, null, false],
    ['60 days, and nobody ever chose', ago(60), null, true],
    ['60 days, and a choice 59 days ago', ago(60), ago(59), false],
    ['60 days, and a choice 60 days ago', ago(60), ago(60), true],
    ['no activity at all', null, null, false],
  ])('%s', (_name, lastActivityMs, choiceMs, isLong) => {
    expect(isLongAbsence({ lastActivityMs, choiceMs, nowMs: NOW })).toBe(isLong);
  });
});

describe('readNewestActivityMs', () => {
  it('is the newest of conversations, agents and transcripts', async () => {
    conversation('old', 90, 70);
    const read = () => readNewestActivityMs(ago(60), { resolveTranscript: resolve });
    expect(await read()).toBe(ago(70));
    listAgents.mockResolvedValue([{ startedAt: new Date(ago(99)).toISOString(), stoppedAt: new Date(ago(65)).toISOString() }]);
    expect(await read()).toBe(ago(65));
  });

  it('does not count a transcript that was only touched, a browse copy of the vault, or a row that was opened or ended', async () => {
    conversation('touched', 90, 70, NOW);
    conversation('copy', 1);
    getOverdeckDatabase().prepare("UPDATE conversations SET origin = 'vault' WHERE name = 'copy'").run();
    getOverdeckDatabase().prepare("UPDATE conversations SET ended_at = ?, last_attached_at = ? WHERE name = 'touched'").run(NOW, NOW);
    expect(await readNewestActivityMs(ago(60), { resolveTranscript: resolve })).toBe(ago(70));
  });

  it('asks only the database when a conversation is new, also an archived one', async () => {
    conversation('new', 3);
    getOverdeckDatabase().prepare('UPDATE conversations SET archived_at = ?').run(NOW);
    expect(await readNewestActivityMs(ago(60), { resolveTranscript: resolve })).toBe(ago(3));
    expect(listAgents).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  });

  it('reads no more transcripts after the first new one', async () => {
    for (let index = 0; index < 30; index += 1) conversation(`c${index}`, 90 + index);
    const transcriptActivityMs = async (path: string) => (path.endsWith('/c0.jsonl') ? ago(2) : ago(90));
    expect(await readNewestActivityMs(ago(60), { resolveTranscript: resolve, transcriptActivityMs })).toBe(ago(2));
    // The newest row comes first; the other seven of its group had begun already.
    expect(resolve.mock.calls[0]![0].name).toBe('c0');
    expect(resolve).toHaveBeenCalledTimes(8);
  });
});

describe('the offer', () => {
  it('comes 60 days after the last activity, and not after 59', async () => {
    conversation('a', 90, 59);
    await start();
    expect(offers()).toBe(false);
    transcript('a', ago(60));
    await start();
    expect(offers()).toBe(true);
    expect(offers(ago(59))).toBe(false);
  });

  it('does not come without any activity, nor when an agent worked yesterday', async () => {
    await start();
    expect(offers()).toBe(false);
    conversation('a', 90);
    listAgents.mockResolvedValue([{ startedAt: new Date(ago(90)).toISOString(), lastActivity: new Date(ago(1)).toISOString() }]);
    await start();
    expect(offers()).toBe(false);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('ends with a new message, and with a new conversation', async () => {
    conversation('a', 90);
    await start();
    expect(offers()).toBe(true);
    noteNewMessage();
    expect(offers()).toBe(false);

    await start();
    expect(offers()).toBe(true);
    conversation('b', 0);
    expect(offers()).toBe(false);
  });

  it('keeps a message that came while a read was under way', async () => {
    conversation('a', 90);
    const reading = start();
    noteNewMessage();
    await reading;
    expect(offers()).toBe(false);
  });

  it('is not ended on the same day by a conversation that the start resumed, but on the next one', async () => {
    conversation('a', 90);
    await start();
    transcript('a', NOW + 1000);
    vi.setSystemTime(NOW + DAY - 1);
    expect(offers()).toBe(true);
    expect(listAgents).toHaveBeenCalledTimes(1);
    vi.setSystemTime(NOW + DAY);
    newestActivityMs();
    await eventually(() => expect(offers()).toBe(false));
    expect(listAgents).toHaveBeenCalledTimes(2);
  });

  it('reads again, and offers nothing meanwhile, when the date of a read that stopped early becomes old', async () => {
    conversation('a', 90, 20);
    conversation('b', 95, 1);
    resolve.mockImplementationOnce(async () => join(TEST_HOME, 'a.jsonl')).mockImplementationOnce(async () => null);
    await readActivityAtStart(resolve);
    expect(newestActivityMs()).toBe(ago(20));

    vi.setSystemTime(ago(20) + LONG_ABSENCE_MS);
    expect(offers()).toBe(false);
    expect(listAgents).toHaveBeenCalledTimes(2);
    await eventually(() => expect(newestActivityMs()).toBe(ago(1)));
    expect(offers()).toBe(false);

    vi.setSystemTime(ago(1) + LONG_ABSENCE_MS);
    expect(offers()).toBe(false);
    await eventually(() => expect(offers()).toBe(true));
  });

  it.each<[string, () => void]>([
    ['fails', () => listAgents.mockRejectedValue(new Error('EIO'))],
    ['takes more than 5 seconds', () => listAgents.mockReturnValue(new Promise(() => {}))],
  ])('does not come when the read %s, and the start goes on; the next read is a day later', async (_how, breakIt) => {
    conversation('a', 90);
    breakIt();
    const started = vi.fn();
    void start().then(started);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(started).toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(offers()).toBe(false);
    expect(listAgents).toHaveBeenCalledTimes(1);

    listAgents.mockResolvedValue([]);
    vi.setSystemTime(Date.now() + DAY);
    expect(offers()).toBe(false);
    await eventually(() => expect(offers()).toBe(true));
    expect(listAgents).toHaveBeenCalledTimes(2);
  });
});
