/** PAN-8371: saved messages are claimed in batches and settled by a proof of the turn. */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { sessionFilePath } from '../../runtimes/storage/claude-code.js';
import { formatMailFileContent, listInboxMessages } from '../monitor-transport.js';
import { claimSavedMail, settleSentMail, waitForSentMail } from '../saved-mail.js';

const AGENT = 'agent-pan-8371';
const NOW = new Date('2026-12-31T21:52:28.000Z');
const SESSION = '01a2c000-0000-7000-8000-000000000001';
const DAY = 24 * 60 * 60 * 1000;

let home: string;
let workspace: string;
let transcript: string;
const agentDir = () => join(home, 'agents', AGENT);
const mail = (...parts: string[]) => join(agentDir(), 'mail', ...parts);

function files(...parts: string[]): string[] {
  if (!existsSync(mail(...parts))) return [];
  return readdirSync(mail(...parts), { withFileTypes: true }).filter((entry) => entry.isFile()).map(({ name }) => name).sort();
}

function save(stem: string, body: string, date: Date | null = NOW): void {
  mkdirSync(mail(), { recursive: true });
  writeFileSync(mail(`${stem}.md`), date ? formatMailFileContent(body, 'pan-tell', date) : `# Message\n\n${body}\n`);
}

const prompt = (text: string) => `${JSON.stringify({ type: 'user', message: { role: 'user', content: text } })}\n`;
const ANSWER = `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', model: 'claude-opus-5-6', content: [] } })}\n`;

function writeTranscript(content: string): void {
  mkdirSync(dirname(transcript), { recursive: true });
  writeFileSync(transcript, content);
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-8371-mail-'));
  workspace = join(home, 'workspace');
  vi.stubEnv('OVERDECK_HOME', home);
  mkdirSync(agentDir(), { recursive: true });
  writeFileSync(join(agentDir(), 'state.json'), JSON.stringify({
    id: AGENT, issueId: 'PAN-8371', workspace, harness: 'claude-code', role: 'work', model: 'claude-opus-5-6',
    status: 'stopped', startedAt: NOW.toISOString(), sessionId: SESSION,
  }));
  writeFileSync(join(agentDir(), 'sessions.json'), `${JSON.stringify({ sessionId: SESSION, at: NOW.toISOString(), source: 'test', harness: 'claude-code' })}\n`);
  transcript = sessionFilePath(workspace, SESSION);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
  rmSync(transcript, { force: true });
});

describe('claimSavedMail', () => {
  it('says nothing when no message is saved', async () => {
    expect(await claimSavedMail(AGENT, { now: NOW })).toBeNull();
    save('2026-12-31T10-00-00-000Z.delivered', 'a receipt');
    save('dedup-abc.pending', 'for the Codex hook');
    expect(await claimSavedMail(AGENT, { now: NOW })).toBeNull();
    expect(files()).toHaveLength(2);
  });

  it('orders time names and dedup names by the written time and moves them to sending/', async () => {
    save('dedup-aaa', 'third', new Date(NOW.getTime() - 1000));
    save('2026-12-31T20-00-00-000Z', 'second', new Date('2026-12-31T20:00:00Z'));
    save('dedup-zzz', 'first', new Date(NOW.getTime() - DAY));

    const batch = await claimSavedMail(AGENT, { now: NOW });

    expect(batch!.id).toMatch(/^saved-mail-20261231T215228-[0-9a-f]{8}$/);
    expect(batch!.text).toBe([
      'Messages saved for you while you were stopped, oldest first. Each shows when it was written. Check that it still holds before you act on it.',
      '[overdeck:agent-message] source: pan-tell at: 2026-12-30T21:52:28.000Z\nfirst\n[overdeck:agent-message] end',
      '[overdeck:agent-message] source: pan-tell at: 2026-12-31T20:00:00.000Z\nsecond\n[overdeck:agent-message] end',
      '[overdeck:agent-message] source: pan-tell at: 2026-12-31T21:52:27.000Z\nthird\n[overdeck:agent-message] end',
      `End of saved messages (${batch!.id}).`,
    ].join('\n\n'));
    expect(files()).toEqual([]);
    expect(files('sending', batch!.id)).toEqual(['2026-12-31T20-00-00-000Z.md', 'dedup-aaa.md', 'dedup-zzz.md']);
  });

  it('uses the singular for one message and cuts a long one', async () => {
    save('one', 'x'.repeat(5000));
    const { text } = (await claimSavedMail(AGENT, { now: NOW }))!;
    expect(text).toContain('A message was saved for you while you were stopped.');
    expect(text).not.toContain('x'.repeat(4001));
    expect(text).toContain(`truncated — run \`pan inbox ${AGENT}\``);
  });

  it('holds what is too old, too many or without a header, names it once, and loses nothing', async () => {
    save('old', 'too old', new Date(NOW.getTime() - 7 * DAY - 1));
    save('no-header', 'from before', null);
    for (let i = 0; i < 12; i += 1) save(`m${String(i).padStart(2, '0')}`, `message ${i}`, new Date(NOW.getTime() - 7 * DAY + i * 1000));

    const batch = (await claimSavedMail(AGENT, { now: NOW }))!;

    expect(batch.text.match(/\[overdeck:agent-message] source/g)).toHaveLength(10);
    expect(batch.text).not.toContain('message 1\n');
    expect(batch.text).toContain('message 2\n');
    expect(batch.text).toContain(
      `4 older saved messages are not shown here and may already have reached you. Read them with: pan inbox ${AGENT} --unsent --limit 14`,
    );
    // The command prints every held message.
    expect(listInboxMessages(AGENT, 14, { unsent: true }).map(({ body }) => body)).toEqual(
      expect.arrayContaining(['too old', 'from before', 'message 0', 'message 1']),
    );

    writeTranscript(prompt(batch.text) + ANSWER);
    expect(await settleSentMail(AGENT)).toBe(true);
    expect(files()).toEqual(['m00.held.md', 'm01.held.md', 'no-header.held.md', 'old.held.md']);
    expect(files('read')).toHaveLength(10);
    expect(files('read').every((name) => name.endsWith('.delivered.md'))).toBe(true);
    expect(readdirSync(mail('sending'))).toEqual([]);

    expect(await claimSavedMail(AGENT, { now: NOW })).toBeNull();
    // A later line counts the new held file, but its command still shows all of them.
    save('old2', 'also too old', new Date(NOW.getTime() - 8 * DAY));
    expect((await claimSavedMail(AGENT, { now: NOW }))!.text).toMatch(
      /^1 older saved message is not shown here and may already have reached you\. Read it with: pan inbox agent-pan-8371 --unsent --limit 5\n\nEnd of saved messages \(saved-mail-[^)]+\)\.$/,
    );
  });

  it.each(['REVIEWER_READY correctness', 'REVIEWER_FAILED security'])('holds the signal "%s" without a line', async (signal) => {
    save('dedup-signal', signal);
    expect(await claimSavedMail(AGENT, { now: NOW })).toBeNull();
    expect(files()).toEqual(['dedup-signal.held.md']);

    save('other', 'a message');
    const { text } = (await claimSavedMail(AGENT, { now: NOW }))!;
    expect(text).not.toContain('REVIEWER_');
    expect(text).not.toContain('not shown here');
  });

  it('leaves a copy of the message of the caller in mail/', async () => {
    save('copy', 'please continue');
    save('other', 'something else');
    const batch = (await claimSavedMail(AGENT, { now: NOW, callerMessage: ' please continue\n' }))!;
    expect(batch.text).toContain('something else');
    expect(batch.text).not.toContain('please continue');
    expect(files()).toEqual(['copy.md']);
  });

  it('takes two equal messages both', async () => {
    save('a', 'continue');
    save('b', 'continue');
    expect((await claimSavedMail(AGENT, { now: NOW }))!.text.match(/\ncontinue\n/g)).toHaveLength(2);
  });

  it('goes on past a file it cannot read', async () => {
    mkdirSync(mail('folder.md'), { recursive: true });
    save('good', 'readable');
    expect((await claimSavedMail(AGENT, { now: NOW }))!.text).toContain('readable');
  });
});

describe('a crash between the launch and the settling', () => {
  it('sends a batch again when the session file shows only the prompt', async () => {
    save('dedup-one', 'fix the test');
    save('old', 'too old', new Date(0));
    const first = (await claimSavedMail(AGENT, { now: NOW }))!;
    writeTranscript(prompt(first.text));
    expect(await settleSentMail(AGENT)).toBe(false);
    expect(files('sending', first.id)).toEqual(['dedup-one.md', 'old.held.md']);

    save('late', 'written after the claim');
    const second = (await claimSavedMail(AGENT, { now: NOW }))!;
    expect(second.id).not.toBe(first.id);
    expect(second.text).toContain('fix the test');
    expect(second.text).toContain('written after the claim');
    expect(second.text).toContain('1 older saved message is');
    expect(readdirSync(mail('sending'))).toEqual([second.id]);
  });

  it('does not send a batch again when the session file shows the answer', async () => {
    save('dedup-one', 'fix the test');
    const first = (await claimSavedMail(AGENT, { now: NOW }))!;
    writeTranscript(prompt(first.text) + ANSWER);
    save('late', 'written after the claim');

    const second = (await claimSavedMail(AGENT, { now: NOW }))!;

    expect(second.text).not.toContain('fix the test');
    expect(second.text).toContain('written after the claim');
    expect(files('read')).toEqual(['dedup-one.delivered.md']);
  });
});

describe('waitForSentMail', () => {
  it('is true at once when nothing was sent', async () => {
    expect(await waitForSentMail(AGENT)).toBe(true);
  });

  it('waits for the answer, and gives up without one', async () => {
    save('one', 'fix the test');
    const batch = (await claimSavedMail(AGENT, { now: NOW }))!;
    writeTranscript(prompt(batch.text));
    vi.useFakeTimers();

    /** Real file reads need real turns of the event loop between the fake ones. */
    const advance = async (ms: number, done: () => boolean) => {
      for (let left = ms; left > 0 && !done(); left -= 500) {
        await vi.waitFor(() => { if (vi.getTimerCount() === 0 && !done()) throw new Error('still reading'); });
        await vi.advanceTimersByTimeAsync(500);
      }
    };
    let result: boolean | undefined;
    void waitForSentMail(AGENT, 2_000).then((value) => { result = value; });
    await advance(10_000, () => result !== undefined);
    expect(result).toBe(false);
    expect(files('sending', batch.id)).toEqual(['one.md']);

    result = undefined;
    void waitForSentMail(AGENT).then((value) => { result = value; });
    await vi.waitFor(() => { expect(vi.getTimerCount()).toBe(1); });
    writeTranscript(prompt(batch.text) + ANSWER);
    await advance(30_000, () => result !== undefined);
    expect(result).toBe(true);
    expect(files('read')).toEqual(['one.delivered.md']);
  });
});
