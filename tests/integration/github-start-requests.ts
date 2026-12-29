/**
 * PAN-7796: requests from outside in the first minute of a start. Each source gets one, through its real intake and its
 * real handler: a signed message for GitHub, a sealed frame of the directory for Linear, Slack and Google Chat, the body
 * of the automation for Jira, a post in the feed for Rally.
 *
 * Each is the owner of this Overdeck, because the request of anybody else waits in "To approve" (PAN-7892).
 *
 * What is made up: the hosts of the other sources, and `pan start`. A `pan` command has no limit. What it makes the server
 * ask has one, so that part runs here (`whatPanStartAsks`).
 */
import { createHmac, randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import { googleChatForwardBody } from '@overdeck/contracts';

import type { MachineKeyPair } from '../../src/lib/anywhere/machine-key.js';
import { OPEN_GATE } from '../helpers/passed.js';
import { FIRST, gitHubTime, WEBHOOK_SECRET, type StartWorld } from './github-start-world.js';

export const TICKET = 2;
export const DEPLOYMENT = 77;
/** It has to be merged before the ticket may start. */
export const BEFORE_IT = 'STA-1';
type Source = 'github' | 'linear' | 'slack' | 'google-chat' | 'jira' | 'rally';

const PERSON = { id: 501, login: 'alice', type: 'User' };
const ARTIFACT = '/hierarchicalrequirement/123';

type Launch = (args: readonly string[], input: { readonly issueId: string; readonly cwd: string }) => Promise<{ completion: Promise<void> }>;

/** The commands that were started, by their ticket, and what was refused meanwhile. */
export interface Happened {
  readonly launched: Map<string, { args: readonly string[]; at: number }>;
  readonly answers: Map<Source, string[]>;
  /** Who asked. */
  readonly refused: string[];
  /** The agents that got the message of a chat. */
  readonly told: string[];
  /** The answers of the server to `pan start`. */
  planning?: unknown;
  startCheck?: unknown;
  readonly receipts: Partial<Record<Source, unknown>>;
  /** The comments of the ticket on GitHub. */
  readonly comments: Array<{ id: number; body: string; at: number }>;
}
export const happened: Happened = { launched: new Map(), answers: new Map(), refused: [], told: [], receipts: {}, comments: [] };

/** Turns the sources on in the home, and teaches the made-up GitHub what they ask. Before the first life. */
export function prepareRequests(world: StartWorld): void {
  appendFileSync(join(world.home, 'config.yaml'), [
    'integrations:', '  github:', `    repositories: [${FIRST}]`, '  linear:', '    delegation: true', '  slack:', '    delegation: true',
    '  google_chat:', '    delegation: true', '  rally:', '    delegation: true', "    allowed_users: ['501']", '',
  ].join('\n'));
  writeFileSync(join(world.home, 'account.json'), JSON.stringify({
    v: 1, baseUrl: 'https://account.example', accessToken: `odd_${'0'.repeat(64)}`, deviceId: 'device-1', label: 'desk',
    githubLogin: PERSON.login, githubId: PERSON.id, signedInAt: new Date().toISOString(),
  }));
  const projects = join(world.home, 'projects.yaml');
  const release = '    verification:\n      release:\n        enabled: true\n        environments:\n          production: {}\n';
  writeFileSync(projects, readFileSync(projects, 'utf8').replace(`github_repo: ${FIRST}\n`, (row) => `${row}${release}`));
  writeFileSync(join(world.root, 'home', '.overdeck', 'github-app', 'app-slug'), 'overdeck-simulated');
  const issue = `/repos/${FIRST}/issues/${TICKET}`;
  const row = ({ id, body }: { id: number; body: string }) => ({ id, body, user: { login: 'overdeck-simulated[bot]', type: 'Bot' }, created_at: gitHubTime(), updated_at: gitHubTime() });
  world.extra = (method, path, body) => {
    const ok = (answer: unknown, status = 200) => ({ status, body: answer });
    if (method === 'GET' && path === `/repos/${FIRST}/collaborators/${PERSON.login}/permission`) return ok({ permission: 'write' });
    if (method === 'GET' && path === `${issue}/comments`) return ok(happened.comments.map(row));
    if (method === 'GET' && path === `/repos/${FIRST}/deployments/${DEPLOYMENT}`) return ok({ id: DEPLOYMENT, sha: 'a'.repeat(40), ref: 'main', environment: 'production', created_at: gitHubTime() });
    if (method === 'GET' && path === `/repos/${FIRST}/deployments/${DEPLOYMENT}/statuses`) return ok([{ id: 1, state: 'success', created_at: gitHubTime(), description: '', log_url: '' }]);
    if (method === 'POST' && path === `${issue}/comments`) {
      const comment = { id: 9_000 + happened.comments.length, body: (JSON.parse(body) as { body: string }).body, at: Date.now() };
      happened.comments.push(comment);
      return ok(row(comment), 201);
    }
    const edited = method === 'PATCH' ? /\/issues\/comments\/(\d+)$/.exec(path)?.[1] : undefined;
    if (edited !== undefined) {
      const comment = happened.comments.find(({ id }) => id === Number(edited))!;
      comment.body = (JSON.parse(body) as { body: string }).body;
      return ok(row(comment));
    }
    if (method === 'POST' && path === `${issue}/labels`) return ok([], 200);
    return null;
  };
}

async function sendToWebhook(event: string, payload: Record<string, unknown>): Promise<number> {
  const { runWebhookHandler } = await import('../../src/dashboard/server/routes/webhooks.js');
  const { Effect } = await import('effect');
  const body = JSON.stringify({ ...payload, repository: { id: 1, full_name: FIRST, private: false } });
  const signature = `sha256=${createHmac('sha256', WEBHOOK_SECRET).update(body, 'utf-8').digest('hex')}`;
  return (await Effect.runPromise(runWebhookHandler(body, { 'x-github-event': event, 'x-hub-signature-256': signature }))).status;
}

/**
 * What `pan start` makes the server ask, through the door that marks its requests as asked for. First the planning reads
 * the ticket and sets its label. After it the start checks the ticket that has to be merged before (`bookStartRefusal`).
 */
async function whatPanStartAsks(): Promise<void> {
  const { Effect, Layer } = await import('effect');
  const { HttpRouter } = await import('effect/unstable/http');
  const { operatorLaneLayer } = await import('../../src/dashboard/server/operator-lane-layer.js');
  const { httpHandler } = await import('../../src/dashboard/server/routes/http-handler.js');
  const { jsonResponse } = await import('../../src/dashboard/server/http-helpers.js');
  const { GitHubClient, GitHubClientOptionalLive } = await import('../../src/dashboard/server/services/github-client.js');
  const { checkOpenPrerequisites } = await import('../../src/lib/orders/prerequisite-check.js');
  const [owner, repo] = FIRST.split('/') as [string, string];
  const web = HttpRouter.toWebHandler(Layer.mergeAll(
    operatorLaneLayer,
    HttpRouter.add('POST', '/api/issues/:id/start-planning', httpHandler(Effect.gen(function* () {
      const github = yield* GitHubClient;
      yield* github.getIssue(owner, repo, TICKET);
      yield* github.getComments(owner, repo, TICKET, 50);
      yield* github.addLabel(owner, repo, TICKET, 'planning');
      return jsonResponse({});
    }).pipe(Effect.provide(GitHubClientOptionalLive)))),
    HttpRouter.add('POST', '/api/agents', httpHandler(Effect.gen(function* () {
      const { states, waits } = yield* Effect.promise(() => checkOpenPrerequisites([BEFORE_IT], new Map()));
      return jsonResponse({ read: [...states.keys()], waits: [...waits.values()] });
    }))),
  ), { disableLogger: true });
  const post = async (path: string) => (await web.handler(new Request(`http://dashboard.test${path}`, { method: 'POST' }))).json();
  happened.planning = await post(`/api/issues/STA-${TICKET}/start-planning`);
  happened.startCheck = await post('/api/agents');
  await web.dispose();
}

/** Starts the delegation of every source as `anywhere-boot.ts` does, and sends one request each at second 10. Returns the undo. */
export async function openRequests(world: StartWorld, pan: { run: Launch | null }): Promise<() => void> {
  const { gitHubBudgetDoor, setGitHubBudgetDoor } = await import('../../src/lib/github-quota/budget.js');
  const { outsideGitHubEvent } = await import('../../src/lib/github-quota/event.js');
  const door = gitHubBudgetDoor()!;
  setGitHubBudgetDoor({
    ...door,
    enter: async (call) => {
      const until = await door.enter(call);
      if (until !== null) happened.refused.push(call.caller);
      return until;
    },
  });
  const said = (source: Source, text: string) => { happened.answers.set(source, [...happened.answers.get(source) ?? [], text]); };
  const launch: Launch = async (args, { issueId }) => {
    happened.launched.set(issueId, { args, at: Date.now() });
    if (issueId === `STA-${TICKET}`) await outsideGitHubEvent(whatPanStartAsks);
    return { completion: new Promise<void>(() => undefined) };
  };
  // The agent of a chat runs once its command ended, and takes the message.
  const agent = {
    runningAgentOf: async (issueId: string) => (happened.launched.has(issueId) ? `agent-${issueId.toLowerCase()}` : null),
    messageAgent: async (agentId: string) => { happened.told.push(agentId); return { delivered: true, queuedToMail: false } as never; },
    launch: async (...started: Parameters<Launch>) => { await launch(...started); return { completion: Promise.resolve() }; },
  };
  const project = { projectKey: 'r2', projectName: 'r2', projectPath: join(world.repositories, 'r2') };

  const { IntegrationLedgerStore, setIntegrationLedger } = await import('../../src/dashboard/server/services/integration-ledger.js');
  const ledger = new IntegrationLedgerStore();
  setIntegrationLedger(ledger);

  // GitHub: the records, the timer of the comments, and the webhook with its own defaults.
  const { GitHubDelegationStore, setGitHubDelegations } = await import('../../src/dashboard/server/services/github-delegations.js');
  const { startGitHubMirror } = await import('../../src/dashboard/server/services/github-mirror-service.js');
  const github = await import('../../src/dashboard/server/services/factory-github.js');
  const store = new GitHubDelegationStore();
  setGitHubDelegations(store);
  const mirror = startGitHubMirror({ store, dashboardUrl: 'http://localhost:3011' });
  github.setGitHubMirror(mirror);
  pan.run = launch;

  // Linear, Slack and Google Chat: one intake, with the handlers that the dashboard registers.
  const { IntegrationHandlerRegistry } = await import('../../src/dashboard/server/services/integration-handlers.js');
  const { receiveIntegration } = await import('../../src/dashboard/server/services/factory-intake.js');
  const { sealTo } = await import('../../services/connect/src/seal.ts');
  const keys: MachineKeyPair = { publicKey: Buffer.alloc(32), secretKey: Buffer.alloc(32) };
  const sodium = createRequire(import.meta.url)('sodium-native') as { crypto_box_seed_keypair(pk: Buffer, sk: Buffer, seed: Buffer): void };
  sodium.crypto_box_seed_keypair(keys.publicKey, keys.secretKey, Buffer.alloc(32, 23));
  const handlers = new IntegrationHandlerRegistry();
  const install = (provider: string, workspaceId: string, person: string) => ({
    provider, workspaceId, workspaceName: 'Acme', environmentId: 'here', status: 'active', installedAt: 0, installer: { id: person, name: 'Alice' }, allowlist: [],
  });
  const installs = { get: async (provider: string, workspaceId: string) => install(provider, workspaceId, provider === 'linear' ? 'u-1' : provider === 'slack' ? 'U0ALICE' : '501') } as never;
  const { LinearSessionStore } = await import('../../src/dashboard/server/services/linear-sessions.js');
  const { createLinearHandler } = await import('../../src/dashboard/server/services/factory-linearStart.js');
  handlers.register(createLinearHandler({
    sessions: new LinearSessionStore(), resolveProject: () => project, trackerOf: () => 'linear', launch,
    api: () => ({
      postActivity: async (_installation: string, _session: string, activity: { body?: string }) => { said('linear', activity.body ?? ''); },
      updateSession: async () => undefined,
      issueDelegation: async (_installation: string, id: string) => ({ issueUuid: `uuid-${id}`, delegatedToApp: true }),
      suggestRepositories: async () => [],
    }) as never,
  }));
  const asks = { click: async () => null, reply: async () => null, idle: async () => undefined } as never;
  const { createSlackHandler } = await import('../../src/dashboard/server/services/factory-slack.js');
  const { SlackThreadStore } = await import('../../src/dashboard/server/services/slack-threads.js');
  handlers.register(createSlackHandler({
    store: new SlackThreadStore(), asks, ...agent,
    api: { post: async (_team: string, post: { text?: string; markdown?: string }) => { said('slack', post.text ?? post.markdown ?? ''); }, readThread: async () => ({ messages: [], more: false }) } as never,
  }));
  const { createGoogleChatHandler } = await import('../../src/dashboard/server/services/factory-google-chat.js');
  const { GoogleChatThreadStore } = await import('../../src/dashboard/server/services/google-chat-threads.js');
  handlers.register(createGoogleChatHandler({
    store: new GoogleChatThreadStore(), asks: { ...(asks as object), hasOpenCard: async () => false } as never, ...agent,
    api: { post: async (_installation: string, _to: unknown, post: { markdown?: string }) => { said('google-chat', post.markdown ?? ''); } } as never,
  }));
  async function receive(provider: 'linear' | 'slack' | 'google-chat', workspaceId: string, envelope: Record<string, unknown>): Promise<void> {
    const eventId = randomUUID();
    const sealed = Buffer.from(sealTo(keys.publicKey, Buffer.from(JSON.stringify({ ...envelope, eventId, provider, receivedAt: Date.now() })))).toString('base64');
    happened.receipts[provider] = await receiveIntegration({ type: 'integration-event', eventId, provider, workspaceId, receivedAt: Date.now(), sealed }, {
      keyPair: async () => keys, environmentId: async () => 'here', installs, ledger, handlers, tokens: {} as never, gate: OPEN_GATE, now: Date.now,
    });
  }

  const { JiraTracker } = await import('../../src/lib/tracker/jira.js');
  const { JiraDelegationStore, setJiraDelegations } = await import('../../src/dashboard/server/services/jira-delegations.js');
  const jira = await import('../../src/dashboard/server/services/factory-jira.js');
  const { startJiraMirror } = await import('../../src/dashboard/server/services/jira-mirror-service.js');
  const jiraStore = new JiraDelegationStore();
  setJiraDelegations(jiraStore);
  const labelled = () => ({
    key: 'JIR-1', fields: { labels: ['overdeck'] },
    changelog: { histories: [{ id: '500', author: { accountId: 'acc-dana', displayName: 'Dana' }, created: new Date().toISOString(), items: [{ field: 'labels', fromString: '', toString: 'overdeck' }] }] },
  });
  const target = { kind: 'jira', projectKey: 'r2', startLabel: 'overdeck', allowedActors: [{ id: 'acc-dana', name: 'Dana' }] } as const;
  const tracker = new JiraTracker({
    credentials: { token: 'simulated', email: 'bot@example.com', site: 'https://acme.atlassian.net' }, projectKey: 'JIR', project: { deployment: 'cloud', site: 'https://acme.atlassian.net' },
    fetchImpl: async (input, init) => {
      const { pathname } = new URL(String(input));
      if (pathname.endsWith('/myself')) return Response.json({ accountId: 'acc-dana', displayName: 'Dana' });
      if (!pathname.endsWith('/comment')) return Response.json(labelled());
      if (init?.method !== 'POST') return Response.json({ comments: [] });
      said('jira', String(init.body));
      return Response.json({ id: '1', author: { accountId: 'acc-dana' }, body: '', created: new Date().toISOString() });
    },
  });
  const issueLink = (id: string) => `http://localhost:3011/issues/${id}`;
  const jiraMirror = startJiraMirror({ store: jiraStore, issueLink, trackerFor: async () => tracker });

  const { startRallyDelegation } = await import('../../src/dashboard/server/services/rally-delegation-service.js');
  const posts: unknown[] = [];
  const rally = startRallyDelegation({
    ledger, rallyConfig: () => ({ apiKey: 'simulated', workspace: '/workspace/12345' }) as never,
    port: () => ({
      listPosts: async () => posts.splice(0),
      resolveArtifact: async () => ({ ok: true, artifact: { objectId: '123', formattedId: 'US100', ref: ARTIFACT, projectId: '67890', url: 'https://rally.example/123' } }),
      projectWithin: async () => true, authorIsServerSet: async () => true, currentUser: async () => '501',
      addPost: async (_ref: string, html: string) => { said('rally', html); return '990001'; },
    }) as never,
    handler: { resolveProject: () => ({ ...project, rallyProject: '/project/67890' }), trackerOf: () => 'rally', pipelineReady: () => true, launch },
  });
  await rally.tick();

  setTimeout(() => {
    void sendToWebhook('issue_comment', {
      action: 'created', installation: { id: 1 }, sender: PERSON,
      issue: { ...world.restIssue(FIRST, world.issues.get(FIRST)!.find(({ number }) => number === TICKET)!), user: PERSON, updated_at: gitHubTime() },
      comment: { id: 51, user: PERSON, body: '@overdeck-simulated please do this', created_at: gitHubTime(), updated_at: gitHubTime() },
    }).then((status) => { happened.receipts.github = status; });
    void sendToWebhook('deployment_status', { deployment: { id: DEPLOYMENT }, deployment_status: { created_at: gitHubTime(), updated_at: gitHubTime() } });
    void receive('linear', 'ws-1', { v: 1, workspaceId: 'ws-1', kind: 'created', sessionId: 'sess-1', actorId: 'u-1', body: JSON.stringify({
      action: 'created', type: 'AgentSessionEvent', organizationId: 'ws-1',
      agentSession: { id: 'sess-1', creatorId: 'u-1', creator: { id: 'u-1', name: 'Alice' }, issue: { identifier: 'ENG-42', title: 'A ticket', url: 'https://linear.app/acme/issue/ENG-42' } },
    }) });
    void receive('slack', 'T1', { v: 2, installationId: 'T1', actorId: 'U0ALICE', body: JSON.stringify({
      type: 'event_callback', team_id: 'T1', event: { type: 'app_mention', user: 'U0ALICE', channel: 'C1', ts: '1700000000.000100', text: '<@U0BOT> fix STB-3' },
    }) });
    void receive('google-chat', '501', {
      v: 2, installationId: '501', actorId: '501', body: googleChatForwardBody({ chat: {
        user: { name: 'users/501', displayName: 'Alice', type: 'HUMAN' },
        messagePayload: { space: { name: 'spaces/S1', displayName: 'Team', spaceType: 'SPACE' }, message: {
          name: 'spaces/S1/messages/m1', sender: { name: 'users/501', type: 'HUMAN' }, argumentText: ' fix STB-4', threadReply: false, thread: { name: 'spaces/S1/threads/t1' },
        } },
      } }),
    });
    void jira.deliverJira(target, Buffer.from(JSON.stringify({ v: 1, event: 'label', issue: 'JIR-1' })), jira.jiraDelegationDeps({
      issueLink, refresh: (key) => { void jiraMirror.reconcileNow(key); }, resolveProject: () => project, launch,
    }), async () => ({ target, prefix: 'JIR', tracker }) as never).then((receipt) => { happened.receipts.jira = receipt; });
    posts.push({ id: '900', text: '@overdeck start', createdAt: Date.now(), userId: '501', artifactRef: ARTIFACT });
    void rally.tick().then(() => { happened.receipts.rally = 'read'; });
  }, 10_000);
  return () => {
    rally.stop();
    mirror.stop();
    jiraMirror.stop();
    github.setGitHubMirror(null);
    setGitHubDelegations(null);
    setJiraDelegations(null);
    setIntegrationLedger(null);
  };
}
