/** PAN-2649 D-8: the agent folders and the small trees. Claude's project folders are in conversation-search-watcher.test.ts. */
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const stats = vi.hoisted(() => ({ count: 0 }));
/** While on, no folder can be listed, as when too many files are open. */
const listing = vi.hoisted(() => ({ fails: false }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const readdir = (...args: Parameters<typeof actual.readdir>) => listing.fails
    ? Promise.reject(Object.assign(new Error('too many open files'), { code: 'EMFILE' }))
    : actual.readdir(...args);
  return { ...actual, readdir, stat: (...args: Parameters<typeof actual.stat>) => { stats.count += 1; return actual.stat(...args); } };
});

import { listAgentTranscripts } from '../../../../lib/conversations/harness-discovery.js';
import type { TranscriptWatchPlan } from '../../../../lib/conversation-search/transcript-sources.js';
import { fixtureUuid, jsonl, TRANSCRIPT_FIXTURES, TRANSCRIPT_KINDS, writeTranscript } from '../../../../lib/conversation-search/__tests__/transcript-fixtures.js';
import { ConversationDirectoryWatcher, FULL_SCAN_EVERY } from '../conversation-directory-watcher.js';

const SCAN_MS = 15_000;
const HOUR = 60 * 60_000;

let home: string;
let agentsRoot: string;
let watcher: ConversationDirectoryWatcher | undefined;
let events: string[];
let walked: string[];

beforeEach(() => {
  // Not setImmediate: the scans do real file reads, and `settled` waits for them with it.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  home = mkdtempSync(join(tmpdir(), 'pan-directory-watcher-'));
  agentsRoot = join(home, '.overdeck', 'agents');
  mkdirSync(agentsRoot, { recursive: true });
  events = [];
  walked = [];
});

afterEach(async () => {
  listing.fails = false;
  await watcher?.close();
  watcher = undefined;
  vi.useRealTimers();
  rmSync(home, { recursive: true, force: true });
});

function plan(overrides: Partial<TranscriptWatchPlan> = {}): TranscriptWatchPlan {
  const list = (name: string) => { walked.push(name); return listAgentTranscripts(agentsRoot, name); };
  return { projectRoots: [], agents: { root: agentsRoot, list }, ...overrides };
}

async function start(watched = plan()): Promise<void> {
  watcher = new ConversationDirectoryWatcher(watched, SCAN_MS);
  for (const event of ['add', 'change', 'unlink'] as const) watcher.on(event, (path) => events.push(`${event} ${path}`));
  await watcher.ready;
  walked = [];
  stats.count = 0;
}

/** Run the next `count` scans by the clock; a scan sets the next timer when it is done. */
async function scans(count: number): Promise<void> {
  for (let done = 0; done < count; done += 1) {
    vi.advanceTimersByTime(SCAN_MS);
    while (vi.getTimerCount() === 0) await new Promise((resolve) => setImmediate(resolve));
  }
}

function age(ms: number, ...paths: string[]): void {
  const then = new Date(Date.now() - ms); // wall-clock-ok: a file time on the faked clock
  for (const path of paths) utimesSync(path, then, then);
}

/** An agent folder whose last write is 48 hours old. */
function quietCodexAgent(name: string, options: { index: boolean }): { dir: string; transcript: string } {
  const transcript = writeTranscript('codex-rollout-jsonl', home, name, TRANSCRIPT_FIXTURES['codex-rollout-jsonl'].user('old'));
  const dir = join(agentsRoot, name);
  if (options.index) writeFileSync(join(dir, 'sessions.json'), jsonl({ sessionId: 'old', at: '2026-12-01T00:00:00Z' }));
  age(48 * HOUR, transcript, dir, ...(options.index ? [join(dir, 'sessions.json')] : []));
  return { dir, transcript };
}

/** The transcript a resume starts, beside the old one. */
function newRollout(name: string): string {
  const path = TRANSCRIPT_FIXTURES['codex-rollout-jsonl'].path(home, name).replace(fixtureUuid(name), fixtureUuid(`${name}-resumed`));
  writeFileSync(path, TRANSCRIPT_FIXTURES['codex-rollout-jsonl'].head);
  return path;
}

describe('agent folders', () => {
  it('sees an append to a transcript quiet for 48 hours within 60 seconds, from the transcript alone', async () => {
    const { dir, transcript } = quietCodexAgent('conv-one', { index: true });
    await start();

    appendFileSync(transcript, '{}\n');
    age(48 * HOUR, dir, join(dir, 'sessions.json'));
    await scans(4);

    expect(events).toEqual([`change ${transcript}`]);
  });

  it('sees the new transcript of a resume within 60 seconds, from sessions.json alone', async () => {
    const { dir } = quietCodexAgent('conv-one', { index: true });
    await start();

    const resumed = newRollout('conv-one');
    appendFileSync(join(dir, 'sessions.json'), jsonl({ sessionId: 'new', at: '2026-12-29T00:00:00Z' }));
    age(48 * HOUR, dir);
    await scans(4);

    expect(events).toEqual([`add ${resumed}`]);
  });

  it('sees the new transcript of a resume within 60 seconds, from the folder alone', async () => {
    const { dir } = quietCodexAgent('conv-one', { index: false });
    await start();

    const resumed = newRollout('conv-one');
    writeFileSync(join(dir, 'launcher.sh'), '');
    await scans(4);

    expect(events).toEqual([`add ${resumed}`]);
  });

  it('sees the transcript of a new agent folder, and follows it at every scan', async () => {
    await start();
    const transcript = writeTranscript('acp-jsonl', home, 'conv-new', TRANSCRIPT_FIXTURES['acp-jsonl'].user('one'));
    await scans(3);
    expect(events).toEqual([`add ${transcript}`]);

    events = [];
    appendFileSync(transcript, '{}\n');
    await scans(1);
    expect(events).toEqual([`change ${transcript}`]);
  });

  it('forgets the transcripts of a removed agent folder', async () => {
    const { dir, transcript } = quietCodexAgent('conv-one', { index: false });
    await start();
    rmSync(dir, { recursive: true });
    await scans(3);
    expect(events).toEqual([`unlink ${transcript}`]);
  });

  it('keeps the transcripts of folders that cannot be listed for a while', async () => {
    const { dir, transcript } = quietCodexAgent('conv-one', { index: true });
    const claude = join(home, 'projects', '-project', 'session.jsonl');
    mkdirSync(dirname(claude), { recursive: true });
    writeFileSync(claude, '{}\n');
    await start(plan({ projectRoots: [join(home, 'projects')] }));

    listing.fails = true;
    await scans(3);
    listing.fails = false;
    expect(events).toEqual([]);

    appendFileSync(transcript, '{}\n');
    age(48 * HOUR, dir, join(dir, 'sessions.json'));
    rmSync(claude);
    await scans(3);
    expect(events.sort()).toEqual([`change ${transcript}`, `unlink ${claude}`]);
  });

  it('checks 9,000 quiet folders only at every third scan and walks them at the twentieth', async () => {
    const count = 9_000;
    const withTranscript = 3;
    for (let index = 0; index < count; index += 1) mkdirSync(join(agentsRoot, `agent-${index}`));
    for (let index = 0; index < withTranscript; index += 1) quietCodexAgent(`agent-${index}`, { index: false });
    for (let index = 0; index < count; index += 1) age(48 * HOUR, join(agentsRoot, `agent-${index}`));
    await start();

    await scans(2);
    expect(stats.count).toBe(0);
    await scans(1);
    // sessions.json is missing, so the folder itself; and each known transcript.
    expect(stats.count).toBe(2 * count + withTranscript);
    stats.count = 0;
    await scans(2);
    expect(stats.count).toBe(0);
    expect(walked).toEqual([]);

    await scans(FULL_SCAN_EVERY - 5);
    expect(walked.sort()).toEqual(['agent-0', 'agent-1', 'agent-2']);
    expect(events).toEqual([]);
  }, 30_000);
});

describe('a Claude conversation resumed in a quiet project', () => {
  it('is seen within 60 seconds, because the session index names its transcript', async () => {
    const projectRoot = join(home, 'projects');
    const transcript = join(projectRoot, '-quiet', 'session.jsonl');
    mkdirSync(dirname(transcript), { recursive: true });
    writeFileSync(transcript, '{}\n');
    const { dir } = quietCodexAgent('conv-one', { index: true });
    age(48 * HOUR, transcript, dirname(transcript));
    await start(plan({ projectRoots: [projectRoot] }));

    appendFileSync(join(dir, 'sessions.json'), jsonl({ sessionId: 's', at: '2026-12-29T00:00:00Z', path: transcript }));
    await scans(3);
    expect(events).toEqual([]);

    // The person writes some time after the resume.
    appendFileSync(transcript, '{}\n');
    await scans(1);
    expect(events).toEqual([`change ${transcript}`]);
  });
});

describe('a new agent folder whose session index names a transcript of a quiet Claude project', () => {
  it('makes the project active', async () => {
    const projectRoot = join(home, 'projects');
    const transcript = join(projectRoot, '-quiet', 'session.jsonl');
    mkdirSync(dirname(transcript), { recursive: true });
    writeFileSync(transcript, '{}\n');
    age(48 * HOUR, transcript, dirname(transcript));
    await start(plan({ projectRoots: [projectRoot] }));

    mkdirSync(join(agentsRoot, 'ext-new'));
    writeFileSync(join(agentsRoot, 'ext-new', 'sessions.json'), jsonl({ sessionId: 's', at: '2026-12-29T00:00:00Z', path: transcript }));
    await scans(3);
    appendFileSync(transcript, '{}\n');
    await scans(1);
    expect(events).toEqual([`change ${transcript}`]);
  });
});

describe('small trees', () => {
  it('are listed at every scan', async () => {
    const transcript = writeTranscript('kimi-wire-jsonl', home, 'conv-one', '');
    age(48 * HOUR, transcript);
    await start({ projectRoots: [], trees: [{ root: join(home, '.kimi-code'), list: async () => [transcript] }] });
    appendFileSync(transcript, '{}\n');
    await scans(1);
    expect(events).toEqual([`change ${transcript}`]);
  });
});

it('lists the transcript of every kind that lies in an agent folder', async () => {
  for (const kind of TRANSCRIPT_KINDS.filter((name) => name !== 'claude-jsonl' && name !== 'kimi-wire-jsonl')) {
    const path = writeTranscript(kind, home, `conv-${kind}`, '');
    expect(await listAgentTranscripts(agentsRoot, `conv-${kind}`)).toEqual([path]);
  }
});
