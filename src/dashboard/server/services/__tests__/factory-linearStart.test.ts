/**
 * PAN-6147 WI-6 to WI-8: the Linear handler against a real `LinearSessionStore` on a temp path, a
 * fake Linear API that records every call, a fake launcher whose `completion` each test settles by
 * hand, and injected projects. No real process, network or projects.yaml is touched.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type DelegationCommand, type DelegationEffect, delegationKey, type IntegrationInstallView } from '@overdeck/contracts';

import { type OverdeckTestDb, setupOverdeckTestDb, teardownOverdeckTestDb } from '../../../../../tests/helpers/overdeck-test-db.js';
import { PASSED_NO_MODEL, PASSED_OWNER } from '../../../../../tests/helpers/passed.js';
import { testGate } from '../../../../../tests/helpers/test-approval-gate.js';
import { usersHomeInUse } from '../../../../../tests/helpers/users-home.js';
import type { MessageDeliveryOutcome } from '../../../../lib/agents/messaging.js';
import { rmSync } from 'node:fs';
import { seedSharedPrefix } from '../../../../../tests/helpers/shared-prefix.js';
import { IssueHomeRefusedError } from '../../../../lib/issue-home.js';
import { issueMembersPath } from '../../../../lib/issue-home-record.js';
import { listProjectsAsync, resolveProjectFromIssueSync, type ProjectConfig } from '../../../../lib/projects.js';

import { intakeDoor } from '../factory-intake.js';
import { CONVERSATION_STOPPED_RESPONSE, lookingThought, noAgentResponse, replySentThought } from '../factory-linearReply.js';
import {
  alreadyRunningThought,
  agentBlockedError,
  CANCELLED_RESPONSE,
  closedResponse,
  createLinearHandler,
  homeQuestion,
  homeRefusedBody,
  NOT_RECOGNIZED_BODY,
  NOTHING_TO_STOP_RESPONSE,
  projectQuestion,
  resumingThought,
  startFailedError,
  startingThought,
  stoppedResponse,
  trackerMismatchError,
  UNPARSEABLE_ERROR,
  type LinearHandler,
  type LinearStartDeps,
  type ResolvedLinearProject,
  type WorkAgentAction,
} from '../factory-linearStart.js';
import type { IntegrationHandlerContext } from '../integration-handlers.js';
import type { IntegrationTokens } from '../integration-tokens.js';
import { LinearApiError, type LinearActivity, type LinearAgentApi, type RepositorySuggestion } from '../linear-agent-api.js';
import type { BindResult, ProjectEntry } from '../linear-project-choice.js';
import { LinearSessionStore } from '../linear-sessions.js';

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);

interface Deferred {
  readonly promise: Promise<void>;
  resolve(): void;
  reject(error: Error): void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeLinear implements LinearAgentApi {
  readonly posts: Array<{ readonly sessionId: string; readonly activity: LinearActivity }> = [];
  readonly delegationCalls: string[] = [];
  /** Queued answers for issueDelegation; when empty, the issue is delegated to the app. */
  readonly delegations: Array<{ issueUuid: string; delegatedToApp: boolean } | null | Error> = [];
  suggestions: readonly RepositorySuggestion[] | Error = [];

  async postActivity(_installationId: string, sessionId: string, activity: LinearActivity): Promise<void> {
    this.posts.push({ sessionId, activity });
  }

  async updateSession(): Promise<void> {}

  async issueDelegation(_installationId: string, identifier: string): Promise<{ issueUuid: string; delegatedToApp: boolean } | null> {
    this.delegationCalls.push(identifier);
    const next = this.delegations.shift();
    if (next instanceof Error) throw next;
    if (next === undefined) return { issueUuid: `uuid-${identifier}`, delegatedToApp: true };
    return next;
  }

  async suggestRepositories(): Promise<readonly RepositorySuggestion[]> {
    if (this.suggestions instanceof Error) throw this.suggestions;
    return this.suggestions;
  }

  /** What Linear has now, for `readPrompt`. */
  prompt: string | null = null;
  async readPrompt(): Promise<string | null> {
    return this.prompt;
  }

  bodies(): string[] {
    return this.posts.map((post) => ('body' in post.activity ? post.activity.body : ''));
  }
}

interface Launch {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly completion: Deferred;
}

const MYN: ResolvedLinearProject = { projectKey: 'myn', projectName: 'Mind Your Now', projectPath: '/projects/myn' };

function projectEntry(key: string, name: string, extra: Partial<ProjectConfig> = {}): ProjectEntry {
  return { key, config: { name, path: `/projects/${key}`, ...extra } };
}

function view(): IntegrationInstallView {
  return {
    provider: 'linear',
    workspaceId: 'ws-1',
    workspaceName: 'Acme',
    environmentId: 'env-1',
    installer: { id: 'u-installer', name: 'Installer' },
    allowlist: [],
    installedAt: NOW,
  } as unknown as IntegrationInstallView;
}

let deliveries = 0;

function effect(
  action: 'start' | 'stop' | 'steer',
  sessionId: string,
  ref: string | null = 'ENG-42',
  text = '',
  eventId?: string,
): Extract<DelegationEffect, { kind: 'run' }> {
  deliveries += 1;
  const base = {
    v: 1 as const,
    provider: 'linear' as const,
    installationId: 'ws-1',
    event: { id: eventId ?? `evt-${deliveries}`, deliveryId: `00000000-0000-4000-8000-${String(deliveries).padStart(12, '0')}`, receivedAt: NOW },
    actorId: 'u-allowed',
    project: null,
    subject: ref === null ? null : { tracker: 'linear' as const, ref, url: null },
    sessionId,
    replyTo: { kind: 'linear-agent-session' as const, sessionId },
  };
  const command: DelegationCommand =
    action === 'steer' ? { ...base, action, text } : action === 'start' && text !== '' ? { ...base, action, text } : { ...base, action };
  return { kind: 'run', command };
}

describe('linearStart', () => {
  let dir: string;
  let sessionsPath: string;
  let sessions: LinearSessionStore;
  let linear: FakeLinear;
  let launches: Launch[];
  let logs: string[];
  let mapped: Map<string, ResolvedLinearProject>;
  let trackers: Map<string, string>;
  let projects: ProjectEntry[];
  let agentAction: WorkAgentAction;
  let enabled: boolean;
  let binds: Array<[string, string]>;
  let runningAgent: string | null;
  let messages: Array<[string, string, { readonly dedupKey?: string }]>;
  let creates: Array<{ readonly projectKey: string; readonly issueId: string }>;
  let stops: string[];
  let handler: LinearHandler;
  const context: IntegrationHandlerContext = { install: view(), tokens: {} as IntegrationTokens, now: NOW };

  function build(overrides: Partial<LinearStartDeps> = {}): LinearHandler {
    return createLinearHandler({
      sessions,
      workAgentAction: async () => agentAction,
      api: () => linear,
      delegationEnabled: async () => enabled,
      listProjects: async () => projects,
      resolveProject: (identifier) => mapped.get(identifier.split('-')[0] ?? '') ?? null,
      trackerOf: (identifier) => trackers.get(identifier.split('-')[0] ?? '') ?? 'linear',
      bindPrefix: async (projectKey, prefix): Promise<BindResult> => {
        binds.push([projectKey, prefix]);
        const project = projects.find((entry) => entry.key === projectKey);
        if (project === undefined) return { ok: false, reason: 'unknown_project' };
        mapped.set(prefix, { projectKey, projectName: project.config.name, projectPath: project.config.path });
        return { ok: true, changed: true };
      },
      launch: async (args, input) => {
        const completion = deferred();
        launches.push({ args, cwd: input.cwd, completion });
        return { completion: completion.promise };
      },
      now: () => NOW,
      log: (line) => logs.push(line),
      // PAN-6149 reply deps: stubs, so no agent, conversation or transcript is touched.
      runningAgentOf: async () => runningAgent,
      pendingQuestions: async () => [],
      mirroredKeys: async () => [],
      answerQuestion: async () => ({ body: { success: true, deliveryOk: true } }),
      messageAgent: async (agentId, message, _caller, opts): Promise<MessageDeliveryOutcome> => {
        messages.push([agentId, message, opts]);
        return { delivered: true, queuedToMail: false };
      },
      createConversation: async (body) => {
        creates.push({ projectKey: body.projectKey, issueId: body.issueId });
        return { status: 201, body: { name: 'brave-otter' } };
      },
      messageConversation: async () => ({ status: 202, body: {} }),
      conversationLastMessageId: async () => null,
      stopConversation: async (name) => {
        stops.push(name);
        return { status: 200, body: { success: true } };
      },
      ...overrides,
    });
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pan-6147-handler-'));
    sessionsPath = join(dir, 'integrations', 'linear-sessions.json');
    sessions = new LinearSessionStore(() => sessionsPath);
    linear = new FakeLinear();
    launches = [];
    logs = [];
    mapped = new Map([['ENG', MYN]]);
    trackers = new Map();
    projects = [projectEntry('myn', 'Mind Your Now'), projectEntry('okf', 'OKF', { gitlab_repo: 'acme/okf' })];
    agentAction = 'start';
    enabled = true;
    binds = [];
    runningAgent = null;
    messages = [];
    creates = [];
    stops = [];
    handler = build();
  });
  afterEach(async () => {
    for (const launch of launches) launch.completion.resolve();
    await handler.idle();
    await rm(dir, { recursive: true, force: true });
  });

  it('leaves an issue of another dashboard to that dashboard, and counts the event as handled (PAN-7850)', async () => {
    const restore = usersHomeInUse();
    runningAgent = 'agent-eng-42';
    try {
      for (const action of ['start', 'steer', 'stop'] as const) {
        await expect(handler.handle(effect(action, 'sess-1', 'ENG-42', 'go on'), context, PASSED_OWNER)).resolves.toEqual({ kind: 'done' });
      }
      await handler.idle();
      expect([linear.posts, launches, messages, creates, stops]).toEqual([[], [], [], [], []]);
      expect(await sessions.get('sess-1')).toBeNull();
      expect(logs).toHaveLength(3);
      expect(logs.every((line) => line.endsWith('elsewhere'))).toBe(true);
    } finally {
      restore();
    }
  });

  it('linearStart applies the configured behavior', async () => {
    // A delegated ENG-42 in a mapped Linear project with no agent: one start, one thought, recorded started.
    await expect(handler.handle(effect('start', 'sess-1'), context, PASSED_OWNER)).resolves.toEqual({ kind: 'done' });
    expect(launches.map((launch) => [launch.args, launch.cwd])).toEqual([[['start', 'ENG-42', '--plan', 'auto'], '/projects/myn']]);
    expect(linear.bodies()).toEqual([startingThought('ENG-42', 'Mind Your Now')]);
    expect(linear.posts[0]?.activity).toMatchObject({ type: 'thought', ephemeral: true });
    expect(await sessions.get('sess-1')).toMatchObject({
      installationId: 'ws-1',
      issueId: 'ENG-42',
      projectKey: 'myn',
      state: 'started',
      runId: 'sess-1',
    });
    launches[0]?.completion.resolve();
    await handler.idle();
    expect(linear.posts).toHaveLength(1);

    // A stopped agent with a saved session resumes instead.
    agentAction = 'resume';
    await handler.handle(effect('start', 'sess-2', 'ENG-43'), context, PASSED_OWNER);
    expect(launches[1]?.args).toEqual(['resume', 'ENG-43']);
    expect(linear.bodies().at(-1)).toBe(resumingThought('ENG-43', 'Mind Your Now'));
    launches[1]?.completion.resolve();

    // A running agent is joined: nothing launches.
    agentAction = 'running';
    await expect(handler.handle(effect('start', 'sess-3', 'ENG-44'), context, PASSED_OWNER)).resolves.toEqual({ kind: 'done' });
    expect(launches).toHaveLength(2);
    expect(linear.bodies().at(-1)).toBe(alreadyRunningThought('ENG-44', 'Mind Your Now'));
    expect((await sessions.get('sess-3'))?.state).toBe('started');
    agentAction = 'start';

    // An unmapped team: one select question whose values are project keys; nothing launches.
    linear.suggestions = [{ hostname: 'gitlab.com', repositoryFullName: 'acme/okf', confidence: 0.9 }];
    await expect(handler.handle(effect('start', 'sess-4', 'OPS-7'), context, PASSED_OWNER)).resolves.toEqual({ kind: 'done' });
    const question = linear.posts.at(-1)?.activity;
    expect(question).toEqual({
      type: 'elicitation',
      body: projectQuestion('OPS', 'OPS-7'),
      options: [
        { label: 'OKF (okf)', value: 'okf' },
        { label: 'Mind Your Now (myn)', value: 'myn' },
      ],
    });
    expect(await sessions.get('sess-4')).toMatchObject({ state: 'awaiting-project', teamKey: 'OPS', projectKey: null });
    expect(launches).toHaveLength(2);

    // A team key with a digit does not parse.
    await expect(handler.handle(effect('start', 'sess-5', 'EN2-42'), context, PASSED_OWNER)).resolves.toEqual({ kind: 'failed', reason: 'unparseable_identifier' });
    expect(linear.posts.at(-1)?.activity).toEqual({ type: 'error', body: UNPARSEABLE_ERROR });

    // A created session that is a mention (the issue is not delegated to Overdeck): PAN-6149 answers
    // it with a project conversation, and nothing launches.
    linear.delegations.push({ issueUuid: 'uuid-ENG-45', delegatedToApp: false });
    await expect(handler.handle(effect('start', 'sess-6', 'ENG-45', '@Overdeck what blocks this?'), context, PASSED_OWNER)).resolves.toEqual({ kind: 'done' });
    expect(creates).toEqual([{ projectKey: 'myn', issueId: 'ENG-45' }]);
    expect(linear.posts.at(-1)?.activity).toEqual({ type: 'thought', body: lookingThought('ENG-45', 'Mind Your Now'), ephemeral: true });
    expect(await sessions.get('sess-6')).toMatchObject({ state: 'conversation', conversationName: 'brave-otter' });
    expect(launches).toHaveLength(2);

    // A prefix whose project tracks issues in GitHub.
    mapped.set('PAN', { projectKey: 'overdeck', projectName: 'Overdeck', projectPath: '/projects/overdeck' });
    trackers.set('PAN', 'github');
    await expect(handler.handle(effect('start', 'sess-7', 'PAN-42'), context, PASSED_OWNER)).resolves.toEqual({ kind: 'failed', reason: 'tracker_mismatch' });
    expect(linear.posts.at(-1)?.activity).toEqual({ type: 'error', body: trackerMismatchError('PAN', 'Overdeck', 'github', 'PAN-42') });
    expect(launches).toHaveLength(2);

    // A start whose command exits non-zero: the follower posts the start-failed error once.
    await handler.handle(effect('start', 'sess-8', 'ENG-46'), context, PASSED_OWNER);
    expect(launches).toHaveLength(3);
    launches[2]?.completion.reject(new Error('pan start exited 1'));
    await handler.idle();
    expect(linear.bodies().filter((body) => body === startFailedError('ENG-46'))).toHaveLength(1);
    expect((await sessions.get('sess-8'))?.state).toBe('failed');

    // Log lines carry the delivery id and an outcome code only.
    for (const line of logs) expect(line).toMatch(/^\[linear-agent\] [0-9a-f-]{36} [a-z_]+$/);
    expect(logs.join('\n')).not.toContain('ENG-');
  });

  it('install() grants start, stop and steer only when delegation is on', async () => {
    await expect(handler.install?.(view())).resolves.toEqual({ capabilities: { start: true, stop: true, steer: true }, project: null });
    enabled = false;
    await expect(handler.install?.(view())).resolves.toEqual({ capabilities: {}, project: null });
  });

  it('linearStart preserves state on refusal or retry', async () => {
    linear.delegations.push(new LinearApiError('unavailable', 'Linear did not answer in time'));
    const start = effect('start', 'sess-retry', 'ENG-41');
    await expect(handler.handle(start, context, PASSED_OWNER)).resolves.toEqual({ kind: 'retry', retryAfterSeconds: 60 });
    expect(launches).toHaveLength(0);
    await expect(sessions.get('sess-retry')).resolves.toBeNull();
    await expect(handler.handle(start, context, PASSED_OWNER)).resolves.toEqual({ kind: 'done' });
    expect(launches).toHaveLength(1);

    linear.delegations.push(new LinearApiError('graphql', 'Linear rejected the request'));
    await expect(handler.handle(effect('start', 'sess-refused', 'ENG-50'), context, PASSED_OWNER)).resolves.toEqual({ kind: 'failed', reason: 'linear_refused' });
    launches[0]?.completion.resolve();

    // Two sessions in ENG-42's active run: the delegating one and one that joined while it ran.
    await handler.handle(effect('start', 'sess-a'), context, PASSED_OWNER);
    agentAction = 'running';
    await handler.handle(effect('start', 'sess-b'), context, PASSED_OWNER);
    agentAction = 'start';
    expect(launches).toHaveLength(2);
    expect((await sessions.get('sess-b'))?.runId).toBe('sess-a');
    launches[1]?.completion.resolve();

    // A stop from the joined session stops the run once; the confirmation follows the kill.
    await expect(handler.handle(effect('stop', 'sess-b'), context, PASSED_OWNER)).resolves.toEqual({ kind: 'done' });
    expect(launches.map((launch) => launch.args).slice(2)).toEqual([['kill', 'ENG-42']]);
    expect(linear.bodies()).not.toContain(stoppedResponse('ENG-42'));
    launches[2]?.completion.resolve();
    await handler.idle();
    expect(linear.bodies().filter((body) => body === stoppedResponse('ENG-42'))).toHaveLength(1);
    await expect(sessions.runOf('ENG-42')).resolves.toMatchObject({ runId: 'sess-a', state: 'stopped' });
    expect((await sessions.get('sess-a'))?.state).toBe('stopped');
    expect((await sessions.get('sess-b'))?.state).toBe('stopped');

    // A new delegation opens a new run; a late stop from the first run stops nothing.
    await handler.handle(effect('start', 'sess-c'), context, PASSED_OWNER);
    expect(launches).toHaveLength(4);
    await expect(sessions.runOf('ENG-42')).resolves.toMatchObject({ runId: 'sess-c', state: 'active' });
    await expect(handler.handle(effect('stop', 'sess-a'), context, PASSED_OWNER)).resolves.toEqual({ kind: 'done' });
    expect(launches).toHaveLength(4);
    expect(linear.posts.at(-1)?.activity).toEqual({ type: 'response', body: NOTHING_TO_STOP_RESPONSE });
    await expect(sessions.runOf('ENG-42')).resolves.toMatchObject({ runId: 'sess-c', state: 'active' });

    // A stop while the project question is open cancels it and starts nothing.
    await handler.handle(effect('start', 'sess-q', 'OPS-7'), context, PASSED_OWNER);
    await expect(handler.handle(effect('stop', 'sess-q'), context, PASSED_OWNER)).resolves.toEqual({ kind: 'done' });
    expect((await sessions.get('sess-q'))?.state).toBe('stopped');
    expect(linear.posts.at(-1)?.activity).toEqual({ type: 'response', body: CANCELLED_RESPONSE });
    expect(launches).toHaveLength(4);

    // A stop while the start is still running waits for it: the kill runs only after the start
    // exits, so "Stopped" never confirms a stop that a later start would undo.
    launches[3]?.completion.resolve();
    await handler.handle(effect('start', 'sess-x', 'ENG-70'), context, PASSED_OWNER);
    const startLaunch = launches.at(-1);
    expect(startLaunch?.args).toEqual(['start', 'ENG-70', '--plan', 'auto']);
    const before = launches.length;
    await expect(handler.handle(effect('stop', 'sess-x'), context, PASSED_OWNER)).resolves.toEqual({ kind: 'done' });
    expect(logs.at(-1)).toMatch(/ stop_waiting$/);
    expect(launches).toHaveLength(before);
    expect(linear.bodies()).not.toContain(stoppedResponse('ENG-70'));
    startLaunch?.completion.resolve();
    await vi.waitFor(() => expect(launches.at(-1)?.args).toEqual(['kill', 'ENG-70']));
    expect(linear.bodies()).not.toContain(stoppedResponse('ENG-70'));
    launches.at(-1)?.completion.resolve();
    await handler.idle();
    expect(linear.bodies().filter((body) => body === stoppedResponse('ENG-70'))).toHaveLength(1);
    expect((await sessions.get('sess-x'))?.state).toBe('stopped');

    // The same when the start fails: the stop still kills after it, and sends the one result.
    await handler.handle(effect('start', 'sess-y', 'ENG-71'), context, PASSED_OWNER);
    const failingStart = launches.at(-1);
    await handler.handle(effect('stop', 'sess-y'), context, PASSED_OWNER);
    failingStart?.completion.reject(new Error('pan start exited 1'));
    await vi.waitFor(() => expect(launches.at(-1)?.args).toEqual(['kill', 'ENG-71']));
    launches.at(-1)?.completion.resolve();
    await handler.idle();
    expect(linear.bodies()).not.toContain(startFailedError('ENG-71'));
    expect(linear.bodies().filter((body) => body === stoppedResponse('ENG-71'))).toHaveLength(1);
    expect((await sessions.get('sess-y'))?.state).toBe('stopped');

    // A stop after the start has exited kills at once, as before.
    await handler.handle(effect('start', 'sess-z', 'ENG-72'), context, PASSED_OWNER);
    launches.at(-1)?.completion.resolve();
    await handler.idle();
    await handler.handle(effect('stop', 'sess-z'), context, PASSED_OWNER);
    expect(launches.at(-1)?.args).toEqual(['kill', 'ENG-72']);
    expect(logs.at(-1)).toMatch(/ stop_launched$/);
    launches.at(-1)?.completion.resolve();
    await handler.idle();

    // With delegation off, install() grants nothing: the intake records the command as 'dashboard'.
    enabled = false;
    await expect(handler.install?.(view())).resolves.toEqual({ capabilities: {}, project: null });
  });
  describe('a ticket without a home (PAN-7807)', () => {
    let cleanup: () => void;
    const shared = { tracker: 'linear' as const, issue_prefix: 'OPS' };
    const live = () => ({
      listProjects: listProjectsAsync,
      resolveProject: (id: string) => resolveProjectFromIssueSync(id),
    });
    beforeEach(() => {
      cleanup = seedSharedPrefix({ ops: { ...shared, name: 'Ops' }, infra: { ...shared, name: 'Infra', github_repo: 'acme/infra' }, okf: { tracker: 'linear' } });
      handler = build(live());
    });
    afterEach(() => {
      rmSync(issueMembersPath('OPS-7'), { force: true });
      cleanup();
    });

    it('asks which of the sharing projects is the home, saves the answer and starts there without asking again', async () => {
      await expect(handler.handle(effect('start', 'sess-h', 'OPS-7'), context, PASSED_OWNER)).resolves.toEqual({ kind: 'done' });
      expect(linear.posts.at(-1)?.activity).toEqual({
        type: 'elicitation',
        body: homeQuestion('OPS', 'OPS-7'),
        options: [{ label: 'Infra (infra)', value: 'infra' }, { label: 'Ops (ops)', value: 'ops' }],
      });
      expect(launches).toHaveLength(0);

      // A project that does not share the prefix is no answer.
      await handler.handle(effect('steer', 'sess-h', 'OPS-7', 'okf'), context, PASSED_OWNER);
      expect(linear.posts.at(-1)?.activity).toMatchObject({ type: 'elicitation', body: NOT_RECOGNIZED_BODY, options: [{ value: 'infra' }, { value: 'ops' }] });

      await expect(handler.handle(effect('steer', 'sess-h', 'OPS-7', 'infra'), context, PASSED_OWNER)).resolves.toEqual({ kind: 'done' });
      expect(launches.map((launch) => [launch.args, launch.cwd])).toEqual([[['start', 'OPS-7', '--plan', 'auto'], '/nowhere/infra']]);
      expect(binds).toEqual([]);
      expect(resolveProjectFromIssueSync('OPS-7')?.projectKey).toBe('infra');
      expect(await sessions.get('sess-h')).toMatchObject({ state: 'started', projectKey: 'infra' });

      const questions = linear.posts.filter((post) => post.activity.type === 'elicitation').length;
      await handler.handle(effect('start', 'sess-i', 'OPS-7'), context, PASSED_OWNER);
      expect(linear.posts.filter((post) => post.activity.type === 'elicitation')).toHaveLength(questions);
    });

    it('asks again with the reason when the answer cannot be the home, and retries when it cannot be saved', async () => {
      handler = build({ ...live(), setHome: async () => { throw new IssueHomeRefusedError('OPS-7 cannot have the home project ops: infra has a branch.'); } });
      await handler.handle(effect('start', 'sess-h', 'OPS-7'), context, PASSED_OWNER);
      await handler.handle(effect('steer', 'sess-h', 'OPS-7', 'ops'), context, PASSED_OWNER);
      expect(linear.posts.at(-1)?.activity).toMatchObject({ type: 'elicitation', body: homeRefusedBody('OPS-7', 'ops') });
      expect(launches).toHaveLength(0);

      handler = build({ ...live(), setHome: async () => { throw new Error('EIO'); } });
      await expect(handler.handle(effect('steer', 'sess-h', 'OPS-7', 'ops'), context, PASSED_OWNER)).resolves.toMatchObject({ kind: 'retry' });
    });
  });

  describe('project choice', () => {
    async function ask(target: LinearHandler, sessionId: string, ref = 'OPS-7'): Promise<void> {
      await expect(target.handle(effect('start', sessionId, ref), context, PASSED_OWNER)).resolves.toEqual({ kind: 'done' });
      expect(linear.posts.at(-1)?.activity.type).toBe('elicitation');
      expect(launches).toHaveLength(0);
    }

    it('binds the team key to the named project and starts once', async () => {
      await ask(handler, 'sess-q');
      await expect(handler.handle(effect('steer', 'sess-q', 'OPS-7', 'OKF (okf)'), context, PASSED_OWNER)).resolves.toEqual({ kind: 'done' });
      expect(binds).toEqual([['okf', 'OPS']]);
      expect(launches.map((launch) => [launch.args, launch.cwd])).toEqual([[['start', 'OPS-7', '--plan', 'auto'], '/projects/okf']]);
      expect(linear.bodies().at(-1)).toBe(startingThought('OPS-7', 'OKF'));
      expect(await sessions.get('sess-q')).toMatchObject({ state: 'started', projectKey: 'okf', runId: 'sess-q' });
      expect(logs.at(-1)).toMatch(/ choice_started$/);
    });

    it('starts after a restart from the question a previous store recorded', async () => {
      await ask(handler, 'sess-r');
      sessions = new LinearSessionStore(() => sessionsPath);
      const restarted = build();
      try {
        await expect(restarted.handle(effect('steer', 'sess-r', 'OPS-7', 'myn'), context, PASSED_OWNER)).resolves.toEqual({ kind: 'done' });
        expect(binds).toEqual([['myn', 'OPS']]);
        expect(launches.map((launch) => launch.args)).toEqual([['start', 'OPS-7', '--plan', 'auto']]);
      } finally {
        for (const launch of launches) launch.completion.resolve();
        await restarted.idle();
      }
    });

    it('asks again when the reply names no eligible project', async () => {
      await ask(handler, 'sess-u');
      const before = linear.posts.length;
      await expect(handler.handle(effect('steer', 'sess-u', 'OPS-7', 'the backend one'), context, PASSED_OWNER)).resolves.toEqual({ kind: 'done' });
      expect(linear.posts).toHaveLength(before + 1);
      expect(linear.posts.at(-1)?.activity).toEqual({
        type: 'elicitation',
        body: NOT_RECOGNIZED_BODY,
        options: [
          { label: 'Mind Your Now (myn)', value: 'myn' },
          { label: 'OKF (okf)', value: 'okf' },
        ],
      });
      expect(binds).toEqual([]);
      expect(launches).toHaveLength(0);
      expect((await sessions.get('sess-u'))?.state).toBe('awaiting-project');
      expect(logs.join('\n')).not.toContain('backend');
    });

    it('passes a reply on a started session to the running agent', async () => {
      await handler.handle(effect('start', 'sess-s'), context, PASSED_OWNER);
      expect(launches).toHaveLength(1);
      runningAgent = 'agent-eng-42';
      await expect(handler.handle(effect('steer', 'sess-s', 'ENG-42', 'please hurry', 'prompted:act-1'), context, PASSED_OWNER)).resolves.toEqual({ kind: 'done' });
      launches[0]?.completion.resolve();
      await handler.idle();
      expect(messages).toHaveLength(1);
      expect(messages[0]?.[0]).toBe('agent-eng-42');
      expect(messages[0]?.[2]).toEqual({ dedupKey: 'linear:prompted:act-1' });
      expect(linear.posts.at(-1)?.activity).toEqual({ type: 'thought', body: replySentThought('ENG-42'), ephemeral: true });
      expect(launches).toHaveLength(1);
      expect(binds).toEqual([]);
    });
  });

  describe('the approval gate (PAN-7881)', () => {
    let db: OverdeckTestDb;
    let approval: ReturnType<typeof testGate>;
    const WAITS = "Your message waits for Installer's approval. No model has read it.";
    const MENTION = { issueUuid: 'uuid-1', delegatedToApp: false };

    beforeEach(() => {
      db = setupOverdeckTestDb();
      approval = testGate(() => NOW);
      use();
    });
    afterEach(() => teardownOverdeckTestDb(db));

    /** Rebuilds the handler and its door. */
    function use(overrides: Partial<LinearStartDeps> = {}): void {
      handler = build(overrides);
      const install = { ...view(), allowlist: [{ id: 'u-allowed', name: 'Mia' }] };
      approval.gate.register(intakeDoor('linear', handler.door!, { installs: { get: async () => install }, tokens: context.tokens, now: () => NOW }));
    }
    /** What the intake does with a command of Mia. */
    async function fromMia(...of: Parameters<typeof effect>): Promise<string> {
      const { command } = effect(...of);
      const admission = await approval.gate.admit({
        door: 'linear', eventKey: delegationKey(command), payload: command, writer: { id: 'u-allowed', name: 'Mia' },
        owner: { id: 'u-installer', name: 'Installer' }, read: () => handler.door!.written(command, context),
      });
      await approval.gate.idle();
      return 'by' in admission ? admission.by : 'waits' in admission ? 'waits' : admission.refused;
    }
    const approve = async (body?: Record<string, unknown>): ReturnType<typeof approval.approve> => {
      const result = await approval.approve(body);
      for (const launch of launches) launch.completion.resolve();
      await handler.idle();
      return result;
    };

    it('a mention waits, and opens a conversation when the owner approves it', async () => {
      linear.delegations.push(MENTION, MENTION);
      expect(await fromMia('start', 'sess-1', 'ENG-42', '@Overdeck what blocks this?')).toBe('waits');
      expect((await approval.entries())[0]).toMatchObject({ text: '@Overdeck what blocks this?', placeLabel: 'Team ENG, ENG-42', target: { issueId: null, projectKey: 'myn', projects: [] } });
      expect([launches, creates, messages, await sessions.get('sess-1')]).toEqual([[], [], [], null]);
      linear.prompt = '@Overdeck what blocks this?';
      expect((await approve()).status).toBe(200);
      expect(creates).toEqual([{ projectKey: 'myn', issueId: 'ENG-42' }]);
      expect(linear.posts.map(({ activity }) => activity)).toEqual([
        { type: 'thought', body: WAITS }, { type: 'thought', body: lookingThought('ENG-42', 'Mind Your Now'), ephemeral: true },
      ]);
      expect(await sessions.get('sess-1')).toMatchObject({ state: 'conversation', pendingTurn: { entryIds: ['m-1'] } });
    });

    it('a delegation waits, starts the issue, and gives its agent the text of the owner', async () => {
      expect(await fromMia('start', 'sess-1', 'ENG-42', 'please fix')).toBe('waits');
      linear.prompt = 'please fix';
      runningAgent = 'agent-eng-42';
      expect((await approve({ text: 'please fix, only the build' })).status).toBe(200);
      expect(launches.map(({ args }) => args)).toEqual([['start', 'ENG-42', '--plan', 'auto']]);
      expect(messages).toHaveLength(1);
      expect(messages[0]![1]).toContain('Linear user u-allowed ("Mia"), approved by the owner of this Overdeck, mentioned Overdeck on ENG-42');
      expect(messages[0]![1]).toContain('only the build');
    });

    it('a delegation without a comment shows what was asked, and ends when it was taken back', async () => {
      await fromMia('start', 'sess-1', 'ENG-42');
      expect((await approval.entries())[0]!.text).toBe('Delegated ENG-42 to Overdeck.');
      expect((await approve()).status).toBe(200);
      expect(launches).toHaveLength(1);
      expect(messages).toEqual([]);

      await fromMia('start', 'sess-2', 'ENG-43');
      linear.delegations.push(MENTION);
      expect(await approve()).toMatchObject({ status: 409, body: { code: 'withdrawn' } });
      expect(launches).toHaveLength(1);
    });

    it('a team without a project gets one from the owner, and Linear is asked nothing', async () => {
      await fromMia('start', 'sess-1', 'OPS-7');
      expect((await approval.entries())[0]!.target).toMatchObject({ issueId: 'OPS-7', projects: [{ key: 'myn' }, { key: 'okf' }] });
      expect(await approve()).toMatchObject({ status: 400, body: { code: 'choose-project' } });
      expect((await approve({ projectKey: 'myn' })).status).toBe(200);
      expect(binds).toEqual([['myn', 'OPS']]);
      expect(launches.map(({ args }) => args[1])).toEqual(['OPS-7']);
      expect(linear.posts.map(({ activity }) => activity.type)).not.toContain('elicitation');
    });

    it('an issue that was closed meanwhile starts nothing, and the writer reads why', async () => {
      await fromMia('start', 'sess-1', 'ENG-42');
      use({ isClosed: () => true });
      expect(await approve()).toMatchObject({ status: 200, body: { nothingStarted: closedResponse('ENG-42') } });
      expect(linear.bodies()).toEqual([WAITS, closedResponse('ENG-42')]);
      expect(launches).toEqual([]);
    });

    it('what could not start goes back to the owner, and the writer reads nothing', async () => {
      await fromMia('start', 'sess-1', 'ENG-42');
      agentAction = 'blocked';
      expect(await approve()).toMatchObject({ status: 502, body: { code: 'not-sent' } });
      expect((await approval.entries())[0]!.lastError).toContain(agentBlockedError('ENG-42'));
      expect(linear.bodies()).toEqual([WAITS]);
    });

    it('a reply for an agent that has ended meanwhile runs nothing, and the writer reads why', async () => {
      runningAgent = 'agent-eng-42';
      linear.delegations.push(MENTION);
      await handler.handle(effect('start', 'sess-1', 'ENG-42', 'hello'), context, PASSED_OWNER);
      await handler.idle();
      expect(await fromMia('steer', 'sess-1', 'ENG-42', 'and the docs')).toBe('waits');
      expect(messages).toHaveLength(1);
      runningAgent = null;
      linear.prompt = 'and the docs';
      expect(await approve()).toMatchObject({ body: { nothingStarted: noAgentResponse('ENG-42') } });
      expect(messages).toHaveLength(1);
      expect(linear.bodies().at(-1)).toBe(noAgentResponse('ENG-42'));
    });

    it('a stop and what only a fixed text answers do not wait, and can start nothing', async () => {
      expect(await fromMia('stop', 'sess-1')).toBe('no-model');
      linear.delegations.push(MENTION);
      expect(await fromMia('start', 'sess-2', 'ENG-42')).toBe('no-model');
      await expect(handler.handle(effect('start', 'sess-3', 'ENG-42'), context, PASSED_NO_MODEL)).rejects.toThrow('wait for the owner');
      expect(launches).toEqual([]);
    });
  });
});

describe('linearStart PAN-6149 wiring', () => {
  let dir: string;
  let sessions: LinearSessionStore;
  let linear: FakeLinear;
  let launches: Launch[];
  let agentAction: WorkAgentAction;
  let runningAgent: string | null;
  let messages: Array<[string, string, { readonly dedupKey?: string }]>;
  let stops: string[];
  let handler: LinearHandler;
  const context: IntegrationHandlerContext = { install: view(), tokens: {} as IntegrationTokens, now: NOW };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pan-6149-handler-'));
    sessions = new LinearSessionStore(() => join(dir, 'integrations', 'linear-sessions.json'));
    linear = new FakeLinear();
    launches = [];
    agentAction = 'running';
    runningAgent = 'agent-eng-42';
    messages = [];
    stops = [];
    handler = createLinearHandler({
      sessions,
      workAgentAction: async () => agentAction,
      api: () => linear,
      delegationEnabled: async () => true,
      listProjects: async () => [projectEntry('myn', 'Mind Your Now')],
      resolveProject: (identifier) => (identifier.startsWith('ENG-') ? MYN : null),
      trackerOf: () => 'linear',
      bindPrefix: async () => ({ ok: true, changed: false }),
      launch: async (args, input) => {
        const completion = deferred();
        launches.push({ args, cwd: input.cwd, completion });
        return { completion: completion.promise };
      },
      now: () => NOW,
      log: () => undefined,
      runningAgentOf: async () => runningAgent,
      pendingQuestions: async () => [],
      mirroredKeys: async () => [],
      answerQuestion: async () => ({ body: { success: true } }),
      messageAgent: async (agentId, message, _caller, opts) => {
        messages.push([agentId, message, opts]);
        return { delivered: true, queuedToMail: false };
      },
      createConversation: async () => ({ status: 201, body: { name: 'brave-otter' } }),
      messageConversation: async () => ({ status: 202, body: {} }),
      conversationLastMessageId: async () => null,
      stopConversation: async (name) => {
        stops.push(name);
        return { status: 200, body: { success: true } };
      },
    });
  });
  afterEach(async () => {
    for (const launch of launches) launch.completion.resolve();
    await handler.idle();
    await rm(dir, { recursive: true, force: true });
  });

  it('passes a delegated mention to the agent that already runs, and launches nothing', async () => {
    await expect(handler.handle(effect('start', 'sess-d', 'ENG-42', 'please also cover the empty case', 'created:sess-d'), context, PASSED_OWNER)).resolves.toEqual({
      kind: 'done',
    });
    await handler.idle();
    expect(linear.posts[0]?.activity).toEqual({ type: 'thought', body: alreadyRunningThought('ENG-42', 'Mind Your Now'), ephemeral: true });
    expect(messages).toHaveLength(1);
    expect(messages[0]?.[0]).toBe('agent-eng-42');
    expect(messages[0]?.[1]).toContain('please also cover the empty case');
    expect(messages[0]?.[2]).toEqual({ dedupKey: 'linear:created:sess-d' });
    expect(linear.posts.at(-1)?.activity).toEqual({ type: 'thought', body: replySentThought('ENG-42'), ephemeral: true });
    expect(launches).toHaveLength(0);
  });

  it('starts a delegated issue whose agent is not running and does not pass the comment on', async () => {
    agentAction = 'start';
    runningAgent = null;
    await handler.handle(effect('start', 'sess-e', 'ENG-42', 'please also cover the empty case', 'created:sess-e'), context, PASSED_OWNER);
    for (const launch of launches) launch.completion.resolve();
    await handler.idle();
    expect(launches.map((launch) => launch.args)).toEqual([['start', 'ENG-42', '--plan', 'auto']]);
    expect(messages).toEqual([]);
  });

  it('stops a mention conversation from Linear Stop, and stops nothing in a mention session', async () => {
    await sessions.upsert({
      sessionId: 'sess-c',
      installationId: 'ws-1',
      issueId: 'ENG-42',
      teamKey: 'ENG',
      projectKey: 'myn',
      runId: null,
      state: 'conversation',
      createdAt: NOW,
      updatedAt: NOW,
      startedAt: null,
      conversationName: 'brave-otter',
      pendingTurn: { sentAt: NOW, baselineMessageId: null, attempts: 0 },
    });
    await expect(handler.handle(effect('stop', 'sess-c'), context, PASSED_OWNER)).resolves.toEqual({ kind: 'done' });
    expect(stops).toEqual(['brave-otter']);
    const stopped = await sessions.get('sess-c');
    expect(stopped?.state).toBe('stopped');
    expect(stopped !== null && 'pendingTurn' in stopped).toBe(false);
    expect(linear.posts.at(-1)?.activity).toEqual({
      type: 'response',
      body: 'Stopped the conversation. Its transcript stays in the Overdeck dashboard on this machine.',
    });
    expect(CONVERSATION_STOPPED_RESPONSE).toBe('Stopped the conversation. Its transcript stays in the Overdeck dashboard on this machine.');

    await sessions.upsert({
      sessionId: 'sess-m',
      installationId: 'ws-1',
      issueId: 'ENG-42',
      teamKey: 'ENG',
      projectKey: 'myn',
      runId: null,
      state: 'mention',
      createdAt: NOW,
      updatedAt: NOW,
      startedAt: null,
    });
    await expect(handler.handle(effect('stop', 'sess-m'), context, PASSED_OWNER)).resolves.toEqual({ kind: 'done' });
    expect(linear.posts.at(-1)?.activity).toEqual({ type: 'response', body: NOTHING_TO_STOP_RESPONSE });
    expect(launches).toHaveLength(0);
    expect(stops).toEqual(['brave-otter']);
  });
});
