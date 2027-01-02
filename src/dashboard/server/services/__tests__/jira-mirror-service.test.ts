/**
 * PAN-6508 WI-8: the Jira mirror against a real JiraDelegationStore on a temporary path and an
 * in-memory Jira that counts every request. Fake timers hold the 30 s tick still.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { DerivedIssueState } from '@overdeck/contracts';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PendingQuestion } from '../../../../lib/agent-enrichment.js';
import { TrackerError } from '../../../../lib/errors.js';
import { IssueNotFoundError, TrackerAuthError } from '../../../../lib/tracker/interface.js';
import { JiraTracker, type JiraCommentDetail } from '../../../../lib/tracker/jira.js';
import { seedSharedPrefix } from '../../../../../tests/helpers/shared-prefix.js';
import { createTrigger, removeTrigger } from '../../../../lib/triggers/store.js';
import { JiraDelegationStore, jiraDelegationKey, type JiraDelegationRecord } from '../jira-delegations.js';
import { _resetTrustedOriginsForTests } from '../../routes/origin-validation.js';
import { QUESTION_OVERDUE_MS, WAITS_FOR_OPERATOR } from '../question-places.js';
import { jiraIssueLink, jiraMirrorTracker, startJiraMirror, TICK_MS, type JiraMirror, type JiraMirrorDeps, type JiraMirrorTracker } from '../jira-mirror-service.js';

const SITE = 'https://acme.atlassian.net';
const KEY = jiraDelegationKey(SITE, 'ACME-12');
const OWN = 'acc-overdeck';
const PR = { number: 57, url: 'https://github.com/acme/web/pull/57', merged: false };

interface StoredComment {
  id: string;
  authorId: string;
  body: string;
}

/** One Jira project: its comments on ACME-12 and every request the mirror made. */
class FakeJira implements JiraMirrorTracker {
  readonly site: string;
  readonly comments: StoredComment[] = [];
  readonly requests: string[] = [];
  failEdit: Error | null = null;
  failAdd: TrackerAuthError | null = null;
  failUser: TrackerAuthError | null = null;
  /** The account the tracker acts as. */
  own = OWN;
  private ids = 100;

  constructor(site = SITE) {
    this.site = site;
  }

  currentUser() {
    this.requests.push('GET myself');
    if (this.failUser) return Effect.fail(this.failUser);
    return Effect.succeed({ id: this.own, name: 'Overdeck Bot' });
  }

  addComment(issueId: string, body: string) {
    this.requests.push(`POST ${issueId}`);
    if (this.failAdd) return Effect.fail(this.failAdd);
    const comment = { id: String((this.ids += 1)), authorId: this.own, body };
    this.comments.push(comment);
    return Effect.succeed(this.detail(comment));
  }

  updateComment(issueId: string, commentId: string, body: string) {
    this.requests.push(`PUT ${issueId}/${commentId}`);
    if (this.failEdit) return Effect.fail(this.failEdit as IssueNotFoundError);
    const comment = this.comments.find((candidate) => candidate.id === commentId);
    if (!comment) return Effect.fail(new IssueNotFoundError({ id: issueId, tracker: 'jira' }));
    comment.body = body;
    return Effect.succeed(undefined);
  }

  findCommentBy(issueId: string, authorId: string, marker: string) {
    this.requests.push(`GET ${issueId} comments`);
    const found = [...this.comments].reverse().find((comment) => comment.authorId === authorId && comment.body.includes(marker));
    return Effect.succeed(found ? this.detail(found) : null);
  }

  private detail(comment: StoredComment): JiraCommentDetail {
    return {
      id: comment.id,
      issueId: 'ACME-12',
      body: comment.body,
      author: 'x',
      authorAssociation: 'MEMBER',
      createdAt: '',
      updatedAt: '',
      authorId: comment.authorId,
      updateAuthorId: comment.authorId,
    };
  }

  statusComments(): StoredComment[] {
    return this.comments.filter((comment) => comment.body.includes('Overdeck status'));
  }
}

let directory: string;
let store: JiraDelegationStore;
let jira: FakeJira;
let trackers: Record<string, JiraMirrorTracker | null>;
let derived: DerivedIssueState | null;
let questions: PendingQuestion[];
let showsQuestions: boolean;
let mirror: JiraMirror;
const log = vi.fn();

function record(overrides: Partial<JiraDelegationRecord> = {}): JiraDelegationRecord {
  return {
    key: KEY,
    site: SITE,
    projectKey: 'web',
    issueId: 'ACME-12',
    runId: 'run-1',
    runStartedAt: Date.now(),
    state: 'started',
    note: 'starting',
    requestedBy: { id: 'acc-dana', name: 'Dana Kim' },
    statusCommentId: null,
    statusHash: null,
    statusDirty: true,
    question: null,
    postedKeys: [],
    lastState: null,
    startedByOwner: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
}

function state(value: DerivedIssueState['state'], pr: typeof PR | null = PR): DerivedIssueState {
  return { issueId: 'ACME-12', state: value, pr, attention: null } as unknown as DerivedIssueState;
}

function start(): JiraMirror {
  return startJiraMirror({
    store,
    trackerFor: async (projectKey) => trackers[projectKey] ?? null,
    issueLink: (issueId) => `https://box.tail1234.ts.net/issues/${issueId}`,
    derivedState: () => derived,
    runningAgent: async () => 'agent-acme-12',
    pendingQuestions: async () => questions,
    showsQuestions: () => showsQuestions,
    workStartNotice: () => null,
    log,
  });
}

beforeEach(async () => {
  vi.useFakeTimers();
  log.mockReset();
  directory = await mkdtemp(join(tmpdir(), 'jira-mirror-'));
  store = new JiraDelegationStore(() => join(directory, 'jira-delegations.json'));
  jira = new FakeJira();
  trackers = { web: jira };
  derived = state('in-review');
  questions = [];
  showsQuestions = true;
  await store.update(KEY, () => record(), Date.now());
  mirror = start();
});

afterEach(async () => {
  mirror.stop();
  vi.useRealTimers();
  await rm(directory, { recursive: true, force: true });
});

describe('jiraIssueLink', () => {
  // `directory` is the empty folder of the outer beforeEach, so no config file supplies an address.
  beforeEach(() => {
    for (const name of [
      'API_PORT', 'PORT', 'DASHBOARD_URL', 'OVERDECK_TRUSTED_ORIGINS',
      'OVERDECK_TRAEFIK_ENABLED', 'OVERDECK_TRAEFIK_DOMAIN', 'TRAEFIK_DOMAIN',
    ]) vi.stubEnv(name, undefined);
    vi.stubEnv('OVERDECK_HOME', directory);
    _resetTrustedOriginsForTests();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    _resetTrustedOriginsForTests();
  });

  it('links to API_PORT when no address is configured', () => {
    vi.stubEnv('API_PORT', '3413');
    vi.stubEnv('PORT', '4000');
    expect(jiraIssueLink('ODF-1')).toBe('http://localhost:3413/issues/ODF-1');
  });

  it('links to PORT when API_PORT is unset', () => {
    vi.stubEnv('PORT', '3414');
    expect(jiraIssueLink('ODF-1')).toBe('http://localhost:3414/issues/ODF-1');
  });

  it('links to 3011 when no port is set', () => {
    expect(jiraIssueLink('ODF-1')).toBe('http://localhost:3011/issues/ODF-1');
  });

  it('prefers DASHBOARD_URL over the port', () => {
    vi.stubEnv('DASHBOARD_URL', 'https://overdeck.localhost');
    vi.stubEnv('API_PORT', '3413');
    expect(jiraIssueLink('ODF-1')).toBe('https://overdeck.localhost/issues/ODF-1');
  });

  it('prefers a trusted https address over DASHBOARD_URL and the port', () => {
    vi.stubEnv('OVERDECK_TRUSTED_ORIGINS', 'https://box.tail1234.ts.net');
    vi.stubEnv('DASHBOARD_URL', 'https://overdeck.localhost');
    vi.stubEnv('API_PORT', '3413');
    expect(jiraIssueLink('ODF-1')).toBe('https://box.tail1234.ts.net/issues/ODF-1');
  });
});

describe('startJiraMirror (PAN-6508)', () => {
  it('creates one status comment, and a second pass with the same facts sends no request', async () => {
    await mirror.reconcileNow();
    expect(jira.statusComments()).toHaveLength(1);
    expect(jira.statusComments()[0]!.body).toContain('[#57](https://github.com/acme/web/pull/57)');
    expect(await store.get(KEY)).toMatchObject({ statusCommentId: jira.statusComments()[0]!.id, statusDirty: false, lastState: 'in-review' });

    const before = jira.requests.length;
    await mirror.reconcileNow();
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(jira.requests.length).toBe(before);
  });

  it('after a restart edits the status comment Overdeck wrote, never one with the marker by another account', async () => {
    jira.comments.push({ id: '50', authorId: 'acc-mallory', body: 'copy `Overdeck status run-1`' });
    jira.comments.push({ id: '51', authorId: OWN, body: '**[Overdeck]** old\n\n`Overdeck status run-1`' });

    await mirror.reconcileNow();

    expect(jira.requests).toContain('PUT ACME-12/51');
    expect(jira.comments.find((comment) => comment.id === '50')!.body).toBe('copy `Overdeck status run-1`');
    expect(jira.comments.find((comment) => comment.id === '51')!.body).toContain('is working on ACME-12: in review.');
    expect(jira.requests.filter((request) => request.startsWith('POST'))).toEqual([]);
    expect(await store.get(KEY)).toMatchObject({ statusCommentId: '51' });

    // The marker only by another account: a new comment is created.
    jira.comments.splice(1, 1);
    await store.update(KEY, (current) => ({ ...current!, statusCommentId: null, statusHash: null, statusDirty: true }), Date.now());
    await mirror.reconcileNow();
    expect(jira.requests.filter((request) => request.startsWith('POST'))).toHaveLength(1);
    expect(jira.comments.find((comment) => comment.id === '50')!.body).toBe('copy `Overdeck status run-1`');
  });

  it('sends no Jira request for a record whose site changed or whose trigger is gone', async () => {
    trackers = { web: new FakeJira('https://other.atlassian.net') };
    await mirror.reconcileNow();
    expect((trackers['web'] as FakeJira).requests).toEqual([]);

    trackers = { web: null };
    await store.update(KEY, (current) => ({ ...current!, statusDirty: true }), Date.now());
    await mirror.reconcileNow();
    expect(jira.requests).toEqual([]);
    expect(log).toHaveBeenCalledWith('[jira-mirror] ACME-12 site refused');
  });

  it('posts exactly one result comment for a run that becomes ready and then merged, and finishes it', async () => {
    await mirror.reconcileNow();
    derived = state('ready');
    await mirror.reconcileNow();
    derived = state('merged', { ...PR, merged: true });
    await mirror.reconcileNow();
    await mirror.reconcileNow();

    const results = jira.comments.filter((comment) => comment.body.includes('Overdeck result run-1'));
    expect(results).toHaveLength(1);
    expect(results[0]!.body).toContain('is ready:');
    expect(await store.get(KEY)).toMatchObject({ state: 'finished', postedKeys: ['result'] });
    expect(jira.statusComments()).toHaveLength(1);
  });

  it('forgets a status comment whose edit answers 404 and creates one new comment on the next pass', async () => {
    await mirror.reconcileNow();
    jira.failEdit = new IssueNotFoundError({ id: 'ACME-12', tracker: 'jira' });
    jira.comments.length = 0;
    derived = state('changes-requested');

    await mirror.reconcileNow();
    expect(await store.get(KEY)).toMatchObject({ statusCommentId: null, statusDirty: true });

    jira.failEdit = null;
    await mirror.reconcileNow();
    expect(jira.statusComments()).toHaveLength(1);
    expect(jira.statusComments()[0]!.body).toContain('making the changes review asked for');
  });

  const refused = () => new TrackerAuthError({ tracker: 'jira', message: 'HTTP 403' });

  it('after the Jira identity changed, creates one status comment in place of the one it cannot edit', async () => {
    await mirror.reconcileNow();
    jira.own = 'acc-new-person';
    jira.failEdit = refused();
    derived = state('changes-requested');
    await mirror.reconcileNow();
    expect(await store.get(KEY)).toMatchObject({ statusCommentId: null, statusHash: null, statusDirty: true });
    expect(jira.statusComments()).toHaveLength(1);

    jira.failEdit = null;
    await mirror.reconcileNow();
    await mirror.reconcileNow();
    expect(jira.statusComments().map((comment) => comment.authorId)).toEqual([OWN, 'acc-new-person']);
    expect(await store.get(KEY)).toMatchObject({ statusCommentId: jira.statusComments()[1]!.id, statusDirty: false });
  });

  describe('against the real Jira client, with the answers Jira Cloud documents', () => {
    /** One Cloud issue's comments over HTTP. An edit of someone else's comment answers `refusal`. */
    function cloud(refusal: { status: number }) {
      const comments: Array<{ id: string; author: { accountId: string }; body: unknown }> = [];
      const calls: string[] = [];
      const me = { accountId: 'old-account' };
      const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const { pathname } = new URL(String(input));
        calls.push(`${init?.method} ${pathname.replace('/rest/api/3', '')}`);
        if (pathname.endsWith('/myself')) return Response.json({ accountId: me.accountId, displayName: 'Me' });
        const body = init?.body ? (JSON.parse(String(init.body)) as { body: unknown }).body : undefined;
        if (init?.method === 'POST') {
          const comment = { id: String(100 + comments.length), author: { accountId: me.accountId }, body };
          comments.push(comment);
          return Response.json(comment);
        }
        if (init?.method === 'PUT') {
          const comment = comments.find((candidate) => pathname.endsWith(`/comment/${candidate.id}`));
          if (comment?.author.accountId !== me.accountId) return new Response('', { status: refusal.status });
          comment.body = body;
          return Response.json(comment);
        }
        return Response.json({ comments });
      }) as typeof fetch;
      trackers.web = new JiraTracker({ credentials: { token: ['t', '1'].join('-'), email: 'a@b.c', site: SITE }, projectKey: 'ACME', fetchImpl });
      return { comments, calls, me };
    }

    it('a 400 for an edit the new account may not make leads to one new comment', async () => {
      const { comments, me } = cloud({ status: 400 });
      await mirror.reconcileNow();
      expect(comments).toHaveLength(1);
      me.accountId = 'new-account';
      derived = state('changes-requested');
      for (let tick = 0; tick < 4; tick += 1) await mirror.reconcileNow();
      expect(comments.map((comment) => comment.author.accountId)).toEqual(['old-account', 'new-account']);
      expect(await store.get(KEY)).toMatchObject({ statusCommentId: comments[1]!.id, statusDirty: false, lastState: 'changes-requested' });
    });

    it('keeps the comment and tries the edit again after a 500', async () => {
      const { comments, calls, me } = cloud({ status: 500 });
      await mirror.reconcileNow();
      me.accountId = 'new-account';
      derived = state('changes-requested');
      calls.length = 0;
      await mirror.reconcileNow();
      await mirror.reconcileNow();
      expect(calls).toEqual([`PUT /issue/ACME-12/comment/${comments[0]!.id}`, `PUT /issue/ACME-12/comment/${comments[0]!.id}`]);
      expect(comments).toHaveLength(1);
      expect((await store.get(KEY))?.statusCommentId).toBe(comments[0]!.id);
    });
  });

  it('picks a run up again after its site was disconnected and reconnected', async () => {
    const disconnected = new TrackerAuthError({ tracker: 'jira', message: 'disconnected' });
    let failure: Error | null = disconnected;
    mirror.stop();
    mirror = startJiraMirror({
      store,
      trackerFor: async () => { if (failure) throw failure; return jira; },
      issueLink: () => 'https://box/issues/x',
      derivedState: () => derived,
      runningAgent: async () => null,
      pendingQuestions: async () => [],
      workStartNotice: () => null,
      log,
    });
    await mirror.reconcileNow();
    expect(jira.requests).toEqual([]);
    expect(log).not.toHaveBeenCalled();
    failure = null;
    await mirror.reconcileNow();
    expect(jira.statusComments()).toHaveLength(1);
  });

  it('keeps the status comment id while the credentials themselves are refused', async () => {
    await mirror.reconcileNow();
    const before = (await store.get(KEY))?.statusCommentId;
    jira.failEdit = refused();
    jira.failUser = refused();
    derived = state('changes-requested');
    await mirror.reconcileNow();
    await mirror.reconcileNow();
    expect(before).toEqual(expect.any(String));
    expect((await store.get(KEY))?.statusCommentId).toBe(before);
    expect(jira.statusComments()).toHaveLength(1);
    expect(log).not.toHaveBeenCalled();
  });

  it('a refused new comment is tried again without ever posting two', async () => {
    jira.failAdd = refused();
    await mirror.reconcileNow();
    await mirror.reconcileNow();
    expect(jira.statusComments()).toHaveLength(0);
    jira.failAdd = null;
    await mirror.reconcileNow();
    await mirror.reconcileNow();
    expect(jira.statusComments()).toHaveLength(1);
  });

  it('shows a writer\'s run only that a decision waits, also with the setting on', async () => {
    await store.update(KEY, () => record({ note: 'message_sent', startedByOwner: false, gateLines: [{ writer: 'Dana Kim', text: 'The owner declined your message.', at: 1 }] }), Date.now());
    questions = [{ toolId: 'q1', timestamp: new Date().toISOString(), questions: [{ question: 'Which database?', header: 'DB', multiSelect: false, options: [{ label: 'SQLite', description: '' }] }] }];
    await vi.advanceTimersByTimeAsync(QUESTION_OVERDUE_MS);
    await mirror.reconcileNow();
    expect(jira.comments).toHaveLength(1);
    const status = jira.comments[0]!.body;
    expect(status).toContain(`- ${WAITS_FOR_OPERATOR}`);
    expect(status).not.toContain('Waiting for an answer');
    expect(status).toContain('\n- Dana Kim: The owner declined your message.');
    expect(status).not.toContain('Last request');
    expect((await store.get(KEY))!.question).toBeNull();
  });

  it('says nothing of a question for 4 hours, then one sentence until it is answered (PAN-8481)', async () => {
    showsQuestions = false;
    questions = [{ toolId: 'q1', timestamp: new Date().toISOString(), questions: [{ question: 'Which database?', header: 'DB', multiSelect: false, options: [{ label: 'SQLite', description: '' }] }] }];
    await mirror.reconcileNow();
    const quiet = jira.statusComments()[0]!.body;
    await vi.advanceTimersByTimeAsync(QUESTION_OVERDUE_MS - 60_000);
    await mirror.reconcileNow();
    expect(jira.statusComments()[0]!.body).toBe(quiet);
    await vi.advanceTimersByTimeAsync(60_000);
    await mirror.reconcileNow();
    expect(jira.statusComments()[0]!.body.split('\n').filter((line) => !quiet.split('\n').includes(line))).toEqual([`- ${WAITS_FOR_OPERATOR}`]);
    questions = [];
    await mirror.reconcileNow();
    expect(jira.statusComments()[0]!.body).toBe(quiet);
    expect([jira.comments.length, (await store.get(KEY))!.question]).toEqual([1, null]);
  });

  it('keeps the record for the next tick when Jira fails, and posts an answerable question once', async () => {
    jira.failEdit = new TrackerError({ tracker: 'jira', operation: 'PUT', message: 'rate limited' });
    await mirror.reconcileNow();
    derived = state('working', null);
    await mirror.reconcileNow();
    expect(log).not.toHaveBeenCalled();
    jira.failEdit = null;

    questions = [{
      toolId: 'toolu_1',
      timestamp: '',
      questions: [{ question: 'Which database?', header: 'DB', multiSelect: false, options: [{ label: 'Postgres', description: '' }, { label: 'SQLite', description: '' }] }],
    }];
    await mirror.reconcileNow();
    await mirror.reconcileNow();
    const posted = jira.comments.filter((comment) => comment.body.includes('Overdeck question toolu_1'));
    expect(posted).toHaveLength(1);
    expect(await store.get(KEY)).toMatchObject({ question: { toolId: 'toolu_1' }, postedKeys: ['q:toolu_1'] });
    expect(jira.statusComments()[0]!.body).toContain('Waiting for an answer to the question below.');
  });

  it('says that the agent waits or did not start, then starting, then working (PAN-7729)', async () => {
    let agent: string | null = null;
    let inFlight = false;
    const workStartNotice = vi.fn<NonNullable<JiraMirrorDeps['workStartNotice']>>(() => 'waiting');
    mirror.stop();
    mirror = startJiraMirror({
      store,
      trackerFor: async () => jira,
      issueLink: () => 'https://box/issues/x',
      derivedState: () => derived,
      runningAgent: async () => agent,
      pendingQuestions: async () => [],
      startInFlight: () => inFlight,
      workStartNotice,
      log,
    });
    const body = () => jira.statusComments()[0]!.body;
    derived = state('working', null);

    await mirror.reconcileNow();
    expect(body()).toContain('the agent is waiting to start.');
    workStartNotice.mockReturnValue('not-started');
    await mirror.reconcileNow();
    expect(body()).toContain('ACME-12: The agent did not start after planning.');
    expect(body()).not.toContain('working');
    expect(workStartNotice).toHaveBeenCalledWith('ACME-12');

    inFlight = true;
    await mirror.reconcileNow();
    expect(body()).toContain('is working on ACME-12: starting.');

    inFlight = false;
    agent = 'agent-acme-12';
    await mirror.reconcileNow();
    expect(body()).toContain('is working on ACME-12: working.');
    expect(jira.statusComments()).toHaveLength(1);

    agent = null;
    derived = state('in-review');
    workStartNotice.mockClear();
    await mirror.reconcileNow();
    expect(body()).toContain('is working on ACME-12: in review.');
    expect(workStartNotice).not.toHaveBeenCalled();
  });

  it('reconciles pending records on the 30 s tick and stops with stop()', async () => {
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(jira.statusComments()).toHaveLength(1);
    mirror.stop();
    await store.update(KEY, (current) => ({ ...current!, statusDirty: true, note: 'message_sent' }), Date.now());
    const before = jira.requests.length;
    await vi.advanceTimersByTimeAsync(TICK_MS * 2);
    expect(jira.requests.length).toBe(before);
  });
});

describe('the tracker of a run (PAN-7807)', () => {
  it('uses the one Jira trigger of the prefix when the run is in another project that shares it', async () => {
    vi.stubEnv('JIRA_API_TOKEN', ['fake', 'jira', 'token'].join('-'));
    vi.stubEnv('JIRA_EMAIL', 'bot@example.com');
    const shared = { tracker: 'jira' as const, issue_prefix: 'ACME', jira: { site: SITE, deployment: 'cloud' as const } };
    const cleanup = seedSharedPrefix({ analytics: shared, monolith: shared, other: { ...shared, issue_prefix: 'OTH' } });
    const { trigger } = await createTrigger({ name: 'acme', target: { kind: 'jira', projectKey: 'analytics', startLabel: 'overdeck', allowedActors: [{ id: 'a', name: 'A' }] } });
    try {
      expect((await jiraMirrorTracker('monolith', 'ACME-3'))?.site).toBe(SITE);
      expect((await jiraMirrorTracker('analytics', 'ACME-3'))?.site).toBe(SITE);
      expect(await jiraMirrorTracker('other', 'OTH-3')).toBeNull();
    } finally {
      await removeTrigger(trigger.id);
      cleanup();
      vi.unstubAllEnvs();
    }
  });
});
