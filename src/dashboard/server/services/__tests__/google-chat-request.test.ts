/**
 * PAN-7718 WI-4: what a Google Chat message asks for, and which record a direct message belongs to.
 */
import { describe, expect, it } from 'vitest';

import { emptyChatRecord } from '../chat-threads.js';
import type { ChatRequest } from '../chat-request.js';
import type { GitHubProjectLookups } from '../factory-github.js';
import { DIRECT_FOLLOW_UP_MS, locateDirect, readGoogleChatRequest, type DirectMessage } from '../google-chat-request.js';
import { directRecordKey, type GoogleChatThreadRecord } from '../google-chat-threads.js';
import type { ProjectEntry } from '../linear-project-choice.js';

const project = (key: string, name: string): ProjectEntry => ({ key, config: { name, path: `/work/${key}` } as ProjectEntry['config'] });
const PROJECTS = [project('myn', 'Mind Your Now'), project('web', 'Web')];
const claims = (issueId: string): { projectKey: string; projectPath: string } | null =>
  ['PAN', 'ENG'].includes(issueId.split('-')[0]!) ? { projectKey: 'web', projectPath: '/work/web' } : null;
const github: GitHubProjectLookups = {
  repos: () => [{ owner: 'eltmon', repo: 'overdeck', prefix: 'PAN' }],
  trackerOf: () => 'github',
  repoOf: (issueId) => ({ owner: 'eltmon', repo: 'overdeck', number: Number(issueId.split('-')[1]) }),
  projectOf: claims,
  missingHome: () => null,
  hasJiraProject: () => false,
};
const missingHome = (issueId: string): string | null => (issueId.startsWith('ACME-') ? `${issueId} has no home project. The prefix ACME is shared by myn and web.` : null);
const read = (text: string, defaultProject: string | null = null): ChatRequest => readGoogleChatRequest(text, { projects: PROJECTS, defaultProject, projectOf: claims, missingHome, github });
const PAN_LINK = 'https://github.com/eltmon/overdeck/issues/123';

describe('readGoogleChatRequest', () => {
  it.each<[string, ChatRequest]>([
    [' fix pan-123, please', { kind: 'issue', issueId: 'PAN-123' }],
    [`look at ${PAN_LINK}.`, { kind: 'issue', issueId: 'PAN-123' }],
    [`(<${PAN_LINK}>) is PAN-123`, { kind: 'issue', issueId: 'PAN-123' }],
    ['https://linear.app/acme/issue/ENG-7/fix-login', { kind: 'issue', issueId: 'ENG-7' }],
    ['https://github.com/other/repo/issues/9 and PAN-123', { kind: 'unknown_link' }],
    ['fix PAN-1 and PAN-2', { kind: 'several_issues' }],
    // An id inside another link is not an issue that the person names.
    ['why does https://a.test/PAN-123 fail in web?', { kind: 'project', projectKey: 'web' }],
    ['web: why is CI red?', { kind: 'project', projectKey: 'web' }],
    // PAN-7807
    ['fix ACME-3', { kind: 'no_home', message: 'ACME-3 has no home project. The prefix ACME is shared by myn and web.' }],
    ['utf-8 is broken', { kind: 'unresolved' }],
    ['Thanks!', { kind: 'nothing' }],
    ['', { kind: 'nothing' }],
  ])('reads %j', (text, request) => {
    expect(read(text)).toEqual(request);
  });

  it.each<[string, ChatRequest]>([
    ['', { kind: 'unresolved' }],
    ['Thanks!', { kind: 'unresolved' }],
    ['fix PAN-123', { kind: 'issue', issueId: 'PAN-123' }],
  ])('with a file that can be loaded, %j asks for something (PAN-7891)', (text, request) => {
    const lookups = { projects: PROJECTS, projectOf: claims, missingHome, github, withFile: true };
    expect(readGoogleChatRequest(text, { ...lookups, defaultProject: null })).toEqual(request);
    if (request.kind === 'unresolved') expect(readGoogleChatRequest(text, { ...lookups, defaultProject: 'myn' })).toEqual({ kind: 'project', projectKey: 'myn', fromPlace: true });
  });

  it('a Linear link whose key has a digit names no issue, so the request starts in the project (PAN-8088)', () => {
    const link = 'fix https://linear.app/acme/issue/T2OOSDP-4';
    expect(read(link, 'web')).toEqual({ kind: 'project', projectKey: 'web', fromPlace: true });
    expect(read(`web: ${link}`)).toEqual({ kind: 'project', projectKey: 'web' });
  });

  it('two issue links are several issues', () => {
    expect(read(`${PAN_LINK} and https://github.com/eltmon/overdeck/issues/124`)).toEqual({ kind: 'several_issues' });
    expect(read(`${PAN_LINK} ${PAN_LINK}`)).toEqual({ kind: 'issue', issueId: 'PAN-123' });
  });

  it('uses the default project only when it is registered and the text names none', () => {
    expect(read('why is CI red?', 'myn')).toEqual({ kind: 'project', projectKey: 'myn', fromPlace: true });
    expect(read('web: why is CI red?', 'myn')).toEqual({ kind: 'project', projectKey: 'web' });
    expect(read('why is CI red?', 'gone')).toEqual({ kind: 'unresolved' });
  });
});

describe('locateDirect (D-6)', () => {
  const NOW = 1_766_800_000_000;
  const RUN = { runId: 'run-1', startedBy: { user: '42', at: NOW }, lastState: null, postedKeys: [] };
  const CONVERSATION = { name: 'otter', startedBy: '42', turn: null };
  const QUESTION = { id: 'c1', at: NOW };
  /** Agents that run now. */
  let running = new Set<string>();
  let starting = new Set<string>();

  /** `minutes` is how long ago the last message reached it. */
  function record(name: string, minutes: number, more: Partial<GoogleChatThreadRecord> = {}): GoogleChatThreadRecord {
    const key = directRecordKey('42', 'DDDD', name);
    return { ...emptyChatRecord({ key, installationId: '42', requester: '42' }, NOW), space: 'DDDD', direct: true, threads: [], askedAt: NOW - minutes * 60_000, ...more };
  }
  const issue = (name: string, minutes: number, issueId: string, more: Partial<GoogleChatThreadRecord> = {}): GoogleChatThreadRecord => record(name, minutes, { issue: { ...RUN, issueId }, ...more });

  /** `<row> <record>`, or null for a new record. */
  async function placeOf(text: string, records: readonly GoogleChatThreadRecord[], more: Partial<DirectMessage> = {}): Promise<string | null> {
    const place = await locateDirect({ action: 'start', thread: null, requester: '42', text, request: read(text), ...more }, records, {
      projects: PROJECTS,
      now: NOW,
      runningAgentOf: async (issueId) => (running.has(issueId) ? `agent-${issueId}` : null),
      isStarting: (key) => starting.has(key),
    });
    return place === null ? null : `${place.by} ${place.record.key.split('-').at(-1)}`;
  }
  const reset = (): void => {
    running = new Set();
    starting = new Set();
  };

  it('a reply in a thread that a record knows goes to the newest such record', async () => {
    reset();
    const records = [record('old', 300, { threads: ['t1'] }), record('new', 200, { threads: ['t1', 't2'] }), record('other', 1, { threads: ['t3'] })];
    for (const action of ['steer', 'stop'] as const) {
      expect(await placeOf('and PAN-9', records, { action, thread: 't1' })).toBe('thread new');
    }
    // A reply in a thread that nobody knows is read like any other message.
    expect(await placeOf('PAN-9', records, { action: 'steer', thread: 't9' })).toBeNull();
    expect(await placeOf('why?', records, { thread: 't1' })).toBeNull();
  });

  it('any other stop goes to the newest record whose work runs now, however old it is', async () => {
    reset();
    running.add('PAN-1');
    const records = [record('done', 1), issue('ended', 2, 'PAN-2'), issue('runs', 3_000, 'PAN-1'), record('talk', 4_000, { conversation: CONVERSATION })];
    expect(await placeOf('stop', records, { action: 'stop' })).toBe('stop runs');
    expect(await placeOf('stop', records, { action: 'stop', thread: 't9' })).toBe('stop runs');
    running.clear();
    expect(await placeOf('stop', records, { action: 'stop' })).toBe('stop talk');
    expect(await placeOf('stop', records.slice(0, 2), { action: 'stop' })).toBeNull();
  });

  it('an issue goes to the record that follows it, else to a new one', async () => {
    reset();
    running.add('PAN-2');
    const records = [issue('first', 5_000, 'PAN-1'), issue('second', 1, 'PAN-2')];
    expect(await placeOf('PAN-1: also the docs', records)).toBe('issue first');
    expect(await placeOf('fix PAN-3', records)).toBeNull();
  });

  it('a message that names a project is new', async () => {
    reset();
    expect(await placeOf('web: why is CI red?', [record('talk', 1, { conversation: CONVERSATION })])).toBeNull();
  });

  it('only a project name answers the open question of the same person', async () => {
    reset();
    const asked = record('asked', 500, { choice: QUESTION });
    expect(await placeOf('Mind Your Now', [asked])).toBe('project_question asked');
    expect(await placeOf('Mind Your Now', [{ ...asked, requestedBy: '7' }])).toBeNull();
    expect(await placeOf('Mind Your Now', [asked, record('newer', 400)])).toBeNull();
    expect(await placeOf('why is CI red?', [asked])).toBeNull();
  });

  it('thanks goes to the newest record with work, else to a new one', async () => {
    reset();
    const records = [record('empty', 1), issue('work', 500, 'PAN-1')];
    expect(await placeOf('thanks!', records)).toBe('small_talk work');
    expect(await placeOf('thanks!', records.slice(0, 1))).toBeNull();
  });

  it('anything else goes to the newest record while its work is open', async () => {
    reset();
    const talk = record('talk', 100, { conversation: CONVERSATION });
    expect(await placeOf('and on main?', [talk])).toBe('recent talk');
    expect(await placeOf('and on main?', [record('claimed', 1, { starting: QUESTION })])).toBe('recent claimed');
    expect(await placeOf('and on main?', [talk, issue('ended', 1, 'PAN-1')])).toBeNull();
    running.add('PAN-1');
    expect(await placeOf('and on main?', [talk, issue('runs', 1, 'PAN-1')])).toBe('recent runs');
  });

  it('counts an issue whose agent is still being planned here as open', async () => {
    reset();
    const planned = issue('planned', 1, 'PAN-1');
    starting.add(planned.key);
    expect(await placeOf('and the docs', [planned])).toBe('recent planned');
  });

  it('after 2 hours a new message starts new work', async () => {
    reset();
    const talk = record('talk', DIRECT_FOLLOW_UP_MS / 60_000, { conversation: CONVERSATION });
    expect(await placeOf('and on main?', [talk])).toBe('recent talk');
    expect(await placeOf('and on main?', [{ ...talk, askedAt: talk.askedAt - 1 }])).toBeNull();
  });

  it('a message that names several issues or an unknown one is only answered', async () => {
    reset();
    const records = [record('talk', 1, { conversation: CONVERSATION })];
    expect(await placeOf('PAN-1 and PAN-2', records)).toBeNull();
    expect(await placeOf('https://github.com/other/repo/issues/9', records)).toBeNull();
  });
});
