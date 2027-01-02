/**
 * `/api/anywhere/integrations` (PAN-6528): the management routes behind Settings → Anywhere →
 * Integrations and `pan integrations`, for the Linear and Slack apps (PAN-6603), the connected Google
 * Chat accounts (PAN-7720) and the Jira sign-in.
 *
 * Admin only (no `route-scopes.ts` row, D-1), and by default not over a channel, so a stolen
 * linked machine cannot edit the account's installs. Every answer, refusals included,
 * carries `Cache-Control: no-store` (NFR-1).
 *
 * `GET /api/anywhere/integrations` reads the installs cache (D-3; `?fresh=1` sends one
 * `integration-list`, whose answer also refills the cache, and waits for a known `jiraSignIn`), the recorded requests of the booted
 * ledger store (D-2, newest first), the directory state, this machine's environment id and the
 * delegation opt-ins of Linear, Slack and Google Chat (D-12). When the installs cannot be read it still answers 200 with
 * `installs: null` and `installsError`. `POST /api/anywhere/integrations/install` answers a
 * single-use install URL (install and reconnect). For Slack it first turns on
 * `integrations.slack.delegation` in this machine's config (`slack-settings.ts`); if that write fails,
 * the answer is its error, without the URL. Google Chat does the same with
 * `integrations.google_chat.delegation` (`google-chat-settings.ts`), and first asks overdeck.ai's
 * `/healthz` whether it offers the app (`directory-health.ts`). `GET …/:provider/:workspaceId/members` lists the
 * people of the Linear or Slack workspace, or of the spaces of a Google Chat connection
 * (`google-chat-lists.ts`), only on the install's target machine (D-6); `?place=<id>` (PAN-7895) asks for the
 * people of one Slack channel or Google Chat space only. `POST …/allowlist`
 * sends one `integration-allowlist` frame after the D-9 checks; its answer refills the installs cache,
 * so the intake's next decision uses the new list (FR-4). `DELETE …/:provider/:workspaceId`
 * uninstalls (FR-5). `POST /api/anywhere/integrations/questions` (PAN-8481) says whether questions of agents show in
 * shared chats and issues of every provider; the list answers the same as `questionsInSharedPlaces`.
 *
 * `GET` and `POST …/slack/:workspaceId/channels` (PAN-6603) read and set the default project of a Slack
 * channel. The map is in this machine's config, and only the install's target machine reads it, so both
 * answer 409 elsewhere (D-4). The POST calls nothing at Slack. `GET` and `POST …/google-chat/:workspaceId/spaces`
 * (PAN-7720) are the same for the spaces of a Google Chat connection.
 *
 * Jira (PAN-6924) is a person's sign-in, not a workspace install: it has no members and no allowlist
 * here, and only its target machine may remove it. The list also says whether overdeck.ai offers the
 * Jira sign-in yet (`jiraSignIn`) and which grant each site uses here (`jiraBindings`). A Jira row of
 * this machine's own active grant carries `jiraPerson` (PAN-6978), the name Jira gives it now; it is
 * absent when not known, and `installer` never names a Jira person.
 * `POST …/jira/activate` makes a verified grant the one a site uses, as a compare-and-set on the grant
 * the caller saw; the site and cloudId come from the directory's view, never from the caller. Removing
 * a grant leaves a disconnected marker on the site that used it, written only once the directory has
 * let it go, so an old API token never takes over by itself. A person
 * asks for that with `POST /api/trackers/jira/token` (`jira-token.ts`), which forgets the site here once
 * the token works, and leaves the grant on overdeck.ai alone (D-13, PAN-8217).
 * `POST …/jira/request` lets the CLI and this machine's other Overdeck processes make one allowlisted
 * Jira call through the primary, which holds the token (D-2). It takes the internal token only, never
 * a browser session, an agent token or a linked machine, and it never answers with a token.
 *
 * Errors map through one table (D-5, PRD 6.3). Log lines carry the route and an error code only:
 * never a token, an install URL or a member name.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { DELEGATION_PROVIDERS, type DirectoryMachineView, type IntegrationInstallView, type IntegrationProvider, type IntegrationUser } from '@overdeck/contracts';

import { loadConfigNoMigration } from '../../../lib/config-yaml.js';
import { GOOGLE_CHAT_SPACE_ID_RE, SLACK_CHANNEL_ID_RE } from '../../../lib/config-yaml/integrations.js';
import { readAccount } from '../../../lib/account/store.js';
import { isPeerDashboardProcess } from '../../../lib/boot-gates.js';
import { ensureEnvironmentIdentity } from '../../../lib/environment-identity.js';
import { saveGoogleChatSpaceProject, turnOnGoogleChatDelegation } from '../../../lib/integrations/google-chat-settings.js';
import { saveQuestionsInSharedPlaces, showsQuestionsInSharedPlaces } from '../../../lib/integrations/outgoing-settings.js';
import { IntegrationsConfigError, saveSlackChannelProject, turnOnSlackDelegation } from '../../../lib/integrations/slack-settings.js';
import { listProjectsAsync } from '../../../lib/projects.js';
import { canonicalJiraSite, JiraBindingConflictError, jiraBindingsSnapshot, markDisconnected, selectBinding } from '../../../lib/tracker/jira-bindings.js';
import { type JiraOAuthError, type JiraOAuthErrorCode, type JiraOAuthRequest, parseJiraOAuthRequest } from '../../../lib/tracker/jira-request.js';
import { channelOfRequest } from '../channel-peer.js';
import { peerWords } from '../../../lib/trial/shared-things.js';
import { jsonResponse } from '../http-helpers.js';
import { approvalGate } from '../services/approval-gate.js';
import { currentDirectoryClient } from '../services/directory-client.js';
import { googleChatOffered } from '../services/directory-health.js';
import { GoogleChatListError, GoogleChatPlaceError, listGoogleChatMembers, listGoogleChatSpaces, type GoogleChatSpaceRow } from '../services/google-chat-lists.js';
import { currentIntegrationInstalls, type IntegrationInstalls } from '../services/integration-installs.js';
import { currentIntegrationLedger, type RecordedRequest } from '../services/integration-ledger.js';
import { INTEGRATION_OFFLINE_MESSAGE, IntegrationRequestError, requestIntegration } from '../services/integration-requests.js';
import { currentIntegrationTokens, ProviderUnauthorizedError, type IntegrationTokens } from '../services/integration-tokens.js';
import { getSharedIssueService } from '../services/issue-service-singleton.js';
import { currentJiraOAuthClient, jiraOAuthErrorOf } from '../services/jira-oauth.js';
import { freshJiraSignInAvailability, jiraSignInAvailability, type JiraSignInAvailability, noteJiraSignInNotOffered } from '../services/jira-sign-in-availability.js';
import { INTEGRATION_NAME_MAX_CHARS, INTEGRATION_USER_ID_RE, LinearApiError, listLinearMembers } from '../services/linear-agent-api.js';
import { chatReactions } from '../services/chat-reactions.js';
import { createSlackWebApi, listSlackChannelMembers, listSlackChannels, listSlackMembers, SlackApiError, type SlackChannel } from '../services/slack-web-api.js';
import { hasDashboardInternalToken, rejectUnauthorizedDashboardRequest, rejectUnsafeDashboardMutationRequest } from './dashboard-auth.js';

export interface IntegrationInstallRow extends IntegrationInstallView {
  /** Where this install's events go. `label` is the directory's machine label, null when unknown. */
  readonly target: { readonly thisMachine: boolean; readonly label: string | null };
  /** PAN-6978: who a Jira sign-in of this machine belongs to, as Jira says now. Absent when not known; `installer` never names a Jira person. */
  readonly jiraPerson?: string;
}

export type IntegrationRequestRow = RecordedRequest;

export interface IntegrationsResponse {
  readonly directory: { readonly signedIn: boolean; readonly state: 'off' | 'connecting' | 'online' | 'refused' };
  readonly environmentId: string;
  /** null when the list could not be read; installsError then says why. */
  readonly installs: readonly IntegrationInstallRow[] | null;
  readonly installsError: { readonly code: string; readonly message: string } | null;
  /** Newest first, at most 100. */
  readonly requests: readonly IntegrationRequestRow[];
  /** What this machine runs instead of only recording it. */
  readonly delegation: { readonly linear: boolean; readonly slack: boolean; readonly googleChat: boolean };
  /** PAN-8481: questions of agents show in the chats and issues that their work came from. */
  readonly questionsInSharedPlaces: boolean;
  /** PAN-8485: the Slack workspaces that were connected without the right to react, by their ids. */
  readonly slackWithoutReactions: readonly string[];
  /** PAN-6924 D-1: the last known answer; `unknown` while signed out. */
  readonly jiraSignIn: JiraSignInAvailability;
  /** Which grant each Jira site uses on this machine; null when the local file cannot be read. */
  readonly jiraBindings: JiraBindingsView | null;
}

export interface QuestionPlacesResponse {
  readonly questionsInSharedPlaces: boolean;
}

export interface JiraBindingsView {
  readonly defaultSite: string | null;
  /**
   * `workspaceId` is null for a disconnected site. `refused` is true when Jira refused the last call
   * with the sign-in, which the directory cannot know: its own view still says active.
   */
  readonly sites: ReadonlyArray<{ readonly site: string; readonly state: 'selected' | 'disconnected'; readonly workspaceId: string | null; readonly refused: boolean }>;
}

export interface JiraBindingsResponse {
  readonly jiraBindings: JiraBindingsView;
}

export interface IntegrationInstallsResponse {
  readonly installs: readonly IntegrationInstallRow[];
}

export interface IntegrationInstallUrlResponse {
  readonly url: string;
  readonly expiresAt: number;
}

export interface IntegrationMember {
  readonly id: string;
  readonly name: string;
  readonly displayName: string;
}

export interface IntegrationMembersResponse {
  readonly members: readonly IntegrationMember[];
  readonly truncated: boolean;
  /** The Slack channel or Google Chat space that was asked for, whose people these are; `name` is null when it is not known. */
  readonly place?: { readonly id: string; readonly name: string | null };
}

export interface SlackChannelsResponse {
  /** The public and private channels the bot is in, by name. */
  readonly channels: readonly SlackChannel[];
  readonly truncated: boolean;
  /** Channel id to project key: the whole map of this machine, which can name channels not listed here. */
  readonly channelProjects: Readonly<Record<string, string>>;
  /** The projects registered on this machine, by key. */
  readonly projects: ReadonlyArray<{ readonly key: string; readonly name: string }>;
}

export interface SlackChannelProjectsResponse {
  readonly channelProjects: Readonly<Record<string, string>>;
}

export interface GoogleChatSpacesResponse {
  /** The spaces of the connection without direct messages, by name; `name` is null for a space without one. */
  readonly spaces: readonly GoogleChatSpaceRow[];
  readonly truncated: boolean;
  /** Space id to project key: the whole map of this machine, which can name spaces not listed here. */
  readonly spaceProjects: Readonly<Record<string, string>>;
  /** The projects registered on this machine, by key. */
  readonly projects: SlackChannelsResponse['projects'];
}

export interface GoogleChatSpaceProjectsResponse {
  readonly spaceProjects: Readonly<Record<string, string>>;
}

const CHANNEL_REFUSAL = 'A linked machine cannot manage this account\'s integrations here';

function noStore(response: HttpServerResponse.HttpServerResponse): HttpServerResponse.HttpServerResponse {
  return HttpServerResponse.setHeader(response, 'Cache-Control', 'no-store');
}

export function json(data: unknown, status = 200): HttpServerResponse.HttpServerResponse {
  return noStore(jsonResponse(data, { status }));
}

/** A channel request first (403), then the dashboard credential check; null when the request may proceed. */
export function refuse(request: HttpServerRequest.HttpServerRequest, mutation: boolean): HttpServerResponse.HttpServerResponse | null {
  if (channelOfRequest(request) !== null) return json({ error: CHANNEL_REFUSAL, code: 'channel' }, 403);
  const refused = mutation ? rejectUnsafeDashboardMutationRequest(request) : rejectUnauthorizedDashboardRequest(request);
  return refused ? noStore(refused) : null;
}

/** PRD 6.3: the HTTP status of an `IntegrationRequestError` code. */
export function statusOfIntegrationError(code: string): number {
  switch (code) {
    case 'bad_frame':
      return 400;
    case 'unknown_install':
      return 404;
    case 'not_target_machine':
    case 'reconnect_required':
    case 'allowlist_full':
    case 'unknown_machine':
      return 409;
    case 'offline':
    case 'integration_not_configured':
    case 'unauthorized':
      return 503;
    case 'timeout':
      return 504;
    default:
      return 502;
  }
}

const PROVIDER_NAMES: Readonly<Record<IntegrationProvider, string>> = { linear: 'Linear', slack: 'Slack', github: 'GitHub', jira: 'Jira', rally: 'Rally', 'google-chat': 'Google Chat' };

/** PAN-6603 D-3: until overdeck.ai has a provider's app, a message of ours says what is missing. */
const NOT_OFFERED: Partial<Record<IntegrationProvider, string>> = {
  slack: 'overdeck.ai does not offer the Slack app yet',
  'google-chat': 'overdeck.ai does not offer the Google Chat app yet',
};

/**
 * D-5: an `IntegrationRequestError`, `LinearApiError`, `SlackApiError`, `GoogleChatListError` or `GoogleChatPlaceError` answers its own fixed message; a
 * `ProviderUnauthorizedError` that survived the token client's retry asks for a reconnect (PRD 6.3);
 * anything else is a logged 500 without its text.
 */
export function errorAnswer(error: unknown, route: string, provider: IntegrationProvider = 'linear'): HttpServerResponse.HttpServerResponse {
  if (error instanceof IntegrationRequestError) {
    const message = (error.code === 'integration_not_configured' ? NOT_OFFERED[provider] : undefined) ?? error.message;
    return json({ error: message, code: error.code }, statusOfIntegrationError(error.code));
  }
  if (error instanceof IntegrationsConfigError) return json({ error: error.message, code: 'config_invalid' }, 422);
  if (error instanceof JiraBindingConflictError) return json({ error: error.message, code: 'binding_changed' }, 409);
  if (error instanceof LinearApiError) return json({ error: error.message, code: `linear_${error.code}` }, 502);
  if (error instanceof SlackApiError) return json({ error: error.message, code: `slack_${error.code}` }, 502);
  if (error instanceof GoogleChatListError) return json({ error: error.message, code: `google_chat_${error.reason}` }, 502);
  if (error instanceof GoogleChatPlaceError) return json({ error: error.message, code: 'unknown_place' }, 404);
  if (error instanceof ProviderUnauthorizedError) {
    return json({ error: `${PROVIDER_NAMES[provider]} refused the access token; reconnect the installation`, code: 'reconnect_required' }, 409);
  }
  console.warn(`[integrations] ${route} internal`);
  return json({ error: 'Integration request failed', code: 'internal' }, 500);
}

function installRowOf(view: IntegrationInstallView, thisEnvironmentId: string, machines: readonly DirectoryMachineView[]): IntegrationInstallRow {
  const label = machines.find((machine) => machine.environmentId === view.environmentId)?.label ?? null;
  return { ...view, target: { thisMachine: view.environmentId === thisEnvironmentId, label } };
}

function directoryMachines(): readonly DirectoryMachineView[] {
  return currentDirectoryClient()?.status().machines ?? [];
}

/** Every view as a row, with `jiraPerson` (PAN-6978) where Jira names this machine's own active grant. The reads run in parallel. */
async function rowsOf(views: readonly IntegrationInstallView[], environmentId: string): Promise<readonly IntegrationInstallRow[]> {
  const machines = directoryMachines();
  const jira = currentJiraOAuthClient();
  return Promise.all(views.map(async (view) => {
    const person = await jira?.personName(view);
    return { ...installRowOf(view, environmentId, machines), ...(person ? { jiraPerson: person } : {}) };
  }));
}

/** The account's installs as rows, from the cache or (`fresh`) from one `integration-list`. */
async function readInstalls(fresh: boolean, environmentId: string): Promise<readonly IntegrationInstallRow[]> {
  const cache = currentIntegrationInstalls();
  if (!cache) throw new IntegrationRequestError('offline', INTEGRATION_OFFLINE_MESSAGE);
  const views = fresh ? (await requestIntegration(currentDirectoryClient(), { type: 'integration-list' })).installs : await cache.list();
  return rowsOf(views, environmentId);
}

async function recordedRequests(): Promise<readonly IntegrationRequestRow[]> {
  const ledger = currentIntegrationLedger();
  if (!ledger) return [];
  try {
    // Copy before reversing: the snapshot is the store's own cached array.
    return [...(await ledger.snapshot()).requests].reverse();
  } catch {
    console.warn('[integrations] GET /api/anywhere/integrations ledger_unreadable');
    return [];
  }
}

async function delegationOptIns(): Promise<IntegrationsResponse['delegation']> {
  try {
    const { linear, slack, googleChat } = (await loadConfigNoMigration()).config.integrations;
    return { linear: linear.delegation === true, slack: slack.delegation === true, googleChat: googleChat.delegation === true };
  } catch {
    return { linear: false, slack: false, googleChat: false };
  }
}

/** Slack said that the right is missing after the workspace was last connected. */
async function slackWithoutReactions(installs: readonly IntegrationInstallRow[]): Promise<string[]> {
  const slack = installs.filter(({ provider }) => provider === 'slack');
  const missingSince = await Promise.all(slack.map(({ workspaceId }) => chatReactions.rightMissingSince('slack', workspaceId)));
  return slack.filter(({ installedAt }, index) => (missingSince[index] ?? 0) > installedAt).map(({ workspaceId }) => workspaceId);
}

function jiraBindingsView(): JiraBindingsView {
  const { defaultSite, sites } = jiraBindingsSnapshot();
  return {
    defaultSite,
    sites: Object.entries(sites).map(([site, entry]) => entry.state === 'selected'
      ? { site, state: entry.state, workspaceId: entry.workspaceId, refused: currentJiraOAuthClient()?.lastOutcome(entry.workspaceId) === 'needs_reconnect' }
      : { site, state: entry.state, workspaceId: null, refused: false }),
  };
}

function readableJiraBindings(): JiraBindingsView | null {
  try {
    return jiraBindingsView();
  } catch (error) {
    console.warn(`[integrations] ${error instanceof Error ? error.message : 'jira bindings unreadable'}`);
    return null;
  }
}

export async function buildIntegrationsResponse(fresh: boolean): Promise<IntegrationsResponse> {
  const status = currentDirectoryClient()?.status();
  const signedIn = status?.signedIn ?? false;
  const jiraSignIn = fresh ? freshJiraSignInAvailability(signedIn) : jiraSignInAvailability(signedIn);
  const { environmentId } = await ensureEnvironmentIdentity();
  let installs: readonly IntegrationInstallRow[] | null = null;
  let installsError: IntegrationsResponse['installsError'] = null;
  try {
    installs = await readInstalls(fresh, environmentId);
  } catch (error) {
    if (!(error instanceof IntegrationRequestError)) throw error;
    installsError = { code: error.code, message: error.message };
  }
  return {
    directory: { signedIn, state: status?.state ?? 'off' },
    environmentId,
    installs,
    installsError,
    requests: await recordedRequests(),
    delegation: await delegationOptIns(),
    questionsInSharedPlaces: showsQuestionsInSharedPlaces(),
    slackWithoutReactions: await slackWithoutReactions(installs ?? []),
    jiraSignIn: await jiraSignIn,
    jiraBindings: readableJiraBindings(),
  };
}

const listRoute = HttpRouter.add(
  'GET',
  '/api/anywhere/integrations',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = refuse(request, false);
    if (refused) return refused;
    const fresh = new URL(request.url, 'http://localhost').searchParams.get('fresh') === '1';
    return yield* Effect.promise(() =>
      buildIntegrationsResponse(fresh).then(
        (body) => json(body),
        (error: unknown) => errorAnswer(error, 'GET /api/anywhere/integrations'),
      ),
    );
  }),
);

/** The request body parsed as JSON, or `undefined` when it is missing or not JSON. */
export function parseJsonBody(text: string): unknown {
  if (text.trim() === '') return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Providers that are connected from here. */
const CONNECTABLE = ['linear', 'slack', 'jira', 'google-chat'] as const;
type ConnectableProvider = (typeof CONNECTABLE)[number];

/** D-10: the install body is exactly `{ provider }`, with a provider that can be connected from here. */
function installProviderOf(body: unknown): ConnectableProvider | null {
  if (!isRecord(body) || Object.keys(body).length !== 1) return null;
  return CONNECTABLE.find((provider) => provider === body['provider']) ?? null;
}

/**
 * PAN-6603 D-1: the opt-in of Slack or Google Chat is written once the URL has arrived, so an install
 * that overdeck.ai refused changes nothing here, and it is on before the first event can come.
 *
 * PAN-7720 D-1: a Worker that does not know Google Chat answers the frame without its request id, so
 * `/healthz` is asked first. When it does not answer, the frame decides. Offline sends neither.
 */
async function installAnswer(provider: ConnectableProvider): Promise<HttpServerResponse.HttpServerResponse> {
  const directory = currentDirectoryClient();
  if (provider === 'google-chat' && directory?.isOnline() && (await googleChatOffered()) === false) {
    throw new IntegrationRequestError('integration_not_configured', 'overdeck.ai has no Google Chat app');
  }
  const { url, expiresAt } = await requestIntegration(directory, { type: 'integration-install-start', provider });
  if (provider === 'slack') await turnOnSlackDelegation();
  if (provider === 'google-chat') await turnOnGoogleChatDelegation();
  return json({ url, expiresAt } satisfies IntegrationInstallUrlResponse);
}

/** FR-5: a single-use install URL; the same route reconnects. The URL appears only in this body (NFR-1). */
const installRoute = HttpRouter.add(
  'POST',
  '/api/anywhere/integrations/install',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = refuse(request, true);
    if (refused) return refused;
    const body = parseJsonBody(yield* request.text.pipe(Effect.orElseSucceed(() => '')));
    const provider = installProviderOf(body);
    if (provider === null) return json({ error: 'The body must be { "provider": "linear" }, { "provider": "slack" }, { "provider": "jira" } or { "provider": "google-chat" }', code: 'bad_request' }, 400);
    return yield* Effect.promise(() =>
      installAnswer(provider).catch((error: unknown) => {
        if (provider === 'jira' && error instanceof IntegrationRequestError && error.code === 'integration_not_configured') noteJiraSignInNotOffered();
        return errorAnswer(error, 'POST /api/anywhere/integrations/install', provider);
      }),
    );
  }),
);

/** D-10: `:provider` and `:workspaceId` checked; an error answer when either is bad. */
function installParams(params: Readonly<Record<string, string | undefined>>): { provider: IntegrationProvider; workspaceId: string } | HttpServerResponse.HttpServerResponse {
  const provider = params['provider'] ?? '';
  const workspaceId = params['workspaceId'] ?? '';
  if (!(DELEGATION_PROVIDERS as readonly string[]).includes(provider)) return json({ error: 'Unknown integration provider', code: 'bad_request' }, 400);
  if (!INTEGRATION_USER_ID_RE.test(workspaceId)) return json({ error: 'The workspace id is not valid', code: 'bad_request' }, 400);
  return { provider: provider as IntegrationProvider, workspaceId };
}

/** Jira has no members or allowlist here; refused before any request. */
function refuseJiraPeople(provider: IntegrationProvider): HttpServerResponse.HttpServerResponse | null {
  return provider === 'jira' ? json({ error: 'A Jira sign-in has no member list or allowlist', code: 'bad_request' }, 400) : null;
}

const UNKNOWN_INSTALL = 'This account has no install in that workspace';

/** `what` is what only the target machine can do, such as "read the Slack member list". */
function notTargetAnswer(label: string | null, what: string): HttpServerResponse.HttpServerResponse {
  const where = label ?? 'the machine this installation sends events to';
  return json({ error: `Only ${where} can ${what}`, code: 'not_target_machine', targetLabel: label }, 409);
}

/** The workspace apps whose people are listed with a token; another provider has no install to list for. */
const MEMBER_LISTERS: Partial<Record<IntegrationProvider, typeof listLinearMembers>> = { linear: listLinearMembers, slack: listSlackMembers };

/** Runs `run` only when the install is known and this machine is its target; checked locally, before any token request. */
export async function onTargetMachine(
  cache: IntegrationInstalls,
  { provider, workspaceId, what }: { readonly provider: IntegrationProvider; readonly workspaceId: string; readonly what: string },
  run: () => Promise<HttpServerResponse.HttpServerResponse>,
): Promise<HttpServerResponse.HttpServerResponse> {
  const install = await cache.get(provider, workspaceId);
  if (!install) return json({ error: UNKNOWN_INSTALL, code: 'unknown_install' }, 404);
  const label = directoryMachines().find((machine) => machine.environmentId === install.environmentId)?.label ?? null;
  if (install.environmentId !== (await ensureEnvironmentIdentity()).environmentId) return notTargetAnswer(label, what);
  try {
    return await run();
  } catch (error) {
    // The Worker moved the target meanwhile: the same answer as the local check.
    if (error instanceof IntegrationRequestError && error.code === 'not_target_machine') return notTargetAnswer(null, what);
    throw error;
  }
}

/** The providers whose people can be asked for by place, with the shape of a place's id (PAN-7895). */
const PLACE_ID_RES: Partial<Record<IntegrationProvider, RegExp>> = { slack: SLACK_CHANNEL_ID_RE, 'google-chat': GOOGLE_CHAT_SPACE_ID_RE };

/** The people of one channel. Its name is only for the heading, so a failure to read it is no failure. */
async function slackPlaceMembers(tokens: IntegrationTokens, teamId: string, id: string): Promise<IntegrationMembersResponse> {
  const [people, name] = await Promise.all([
    listSlackChannelMembers({ tokens }, teamId, id),
    createSlackWebApi({ tokens }).channelName(teamId, id).catch(() => null),
  ]);
  return { ...people, place: { id, name } };
}

/** FR-3, D-6. `place` is one channel or space, already checked. */
async function membersAnswer(provider: IntegrationProvider, workspaceId: string, place?: string): Promise<HttpServerResponse.HttpServerResponse> {
  const cache = currentIntegrationInstalls();
  const answerWith = (installs: IntegrationInstalls, list: () => Promise<IntegrationMembersResponse>) =>
    onTargetMachine(installs, { provider, workspaceId, what: `read the ${PROVIDER_NAMES[provider]} member list` }, async () => {
      const { members, truncated, place: listed } = await list();
      return json({ members, truncated, ...(listed ? { place: listed } : {}) } satisfies IntegrationMembersResponse);
    });
  // No machine holds a token for Google Chat: overdeck.ai asks Google.
  if (cache && provider === 'google-chat') return answerWith(cache, () => listGoogleChatMembers({ directory: currentDirectoryClient() }, workspaceId, place));
  const tokens = currentIntegrationTokens();
  if (!cache || !tokens) return json({ error: INTEGRATION_OFFLINE_MESSAGE, code: 'offline' }, 503);
  if (place !== undefined) return answerWith(cache, () => slackPlaceMembers(tokens, workspaceId, place));
  const listMembers = MEMBER_LISTERS[provider];
  if (!listMembers) return json({ error: UNKNOWN_INSTALL, code: 'unknown_install' }, 404);
  return answerWith(cache, () => listMembers({ tokens }, workspaceId));
}

const membersRoute = HttpRouter.add(
  'GET',
  '/api/anywhere/integrations/:provider/:workspaceId/members',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = refuse(request, false);
    if (refused) return refused;
    const params = installParams(yield* HttpRouter.params);
    if (HttpServerResponse.isHttpServerResponse(params)) return params;
    const noPeople = refuseJiraPeople(params.provider);
    if (noPeople) return noPeople;
    const place = new URL(request.url, 'http://localhost').searchParams.get('place') ?? undefined;
    if (place !== undefined && !PLACE_ID_RES[params.provider]?.test(place)) return json({ error: 'The place id is not valid', code: 'bad_request' }, 400);
    return yield* Effect.promise(() =>
      membersAnswer(params.provider, params.workspaceId, place).catch((error: unknown) =>
        errorAnswer(error, 'GET /api/anywhere/integrations/:provider/:workspaceId/members', params.provider),
      ),
    );
  }),
);

const CHANGE_CHANNEL_DEFAULTS = 'change the channel defaults of this workspace';

async function registeredProjects(): Promise<SlackChannelsResponse['projects']> {
  const projects = (await listProjectsAsync()).map(({ key, config }) => ({ key, name: config.name || key }));
  return projects.sort((a, b) => a.key.localeCompare(b.key));
}

/** PAN-6603 FR-4: the bot's channels, this machine's channel map and the projects to choose from. */
async function channelsAnswer(workspaceId: string): Promise<HttpServerResponse.HttpServerResponse> {
  const cache = currentIntegrationInstalls();
  const tokens = currentIntegrationTokens();
  if (!cache || !tokens) return json({ error: INTEGRATION_OFFLINE_MESSAGE, code: 'offline' }, 503);
  return onTargetMachine(cache, { provider: 'slack', workspaceId, what: CHANGE_CHANNEL_DEFAULTS }, async () => {
    const { channels, truncated } = await listSlackChannels({ tokens }, workspaceId);
    const { channelProjects } = (await loadConfigNoMigration()).config.integrations.slack;
    return json({ channels, truncated, channelProjects, projects: await registeredProjects() } satisfies SlackChannelsResponse);
  });
}

/** Exactly `{ <idField>, projectKey }`; a null project clears the default. */
function projectChoiceOf(body: unknown, idField: string, idPattern: RegExp): { readonly id: string; readonly projectKey: string | null } | null {
  if (!isRecord(body) || Object.keys(body).length !== 2) return null;
  const { [idField]: id, projectKey } = body;
  if (typeof id !== 'string' || !idPattern.test(id)) return null;
  return projectKey === null || typeof projectKey === 'string' ? { id, projectKey } : null;
}

/** The refusal of a project that this machine does not know; null when it may be stored. */
async function refuseUnknownProject(projectKey: string | null): Promise<HttpServerResponse.HttpServerResponse | null> {
  if (projectKey === null || (await registeredProjects()).some(({ key }) => key === projectKey)) return null;
  return json({ error: 'That project is not registered on this machine', code: 'bad_request' }, 400);
}

async function saveChannelAnswer(workspaceId: string, body: unknown): Promise<HttpServerResponse.HttpServerResponse> {
  const cache = currentIntegrationInstalls();
  if (!cache) return json({ error: INTEGRATION_OFFLINE_MESSAGE, code: 'offline' }, 503);
  const choice = projectChoiceOf(body, 'channelId', SLACK_CHANNEL_ID_RE);
  if (choice === null) return json({ error: 'The body must be { "channelId": a Slack channel id, "projectKey": a project key or null }', code: 'bad_request' }, 400);
  return onTargetMachine(cache, { provider: 'slack', workspaceId, what: CHANGE_CHANNEL_DEFAULTS }, async () =>
    (await refuseUnknownProject(choice.projectKey)) ??
    json({ channelProjects: await saveSlackChannelProject(choice.id, choice.projectKey) } satisfies SlackChannelProjectsResponse));
}

const channelsRoute = HttpRouter.add(
  'GET',
  '/api/anywhere/integrations/slack/:workspaceId/channels',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = refuse(request, false);
    if (refused) return refused;
    const params = installParams({ ...(yield* HttpRouter.params), provider: 'slack' });
    if (HttpServerResponse.isHttpServerResponse(params)) return params;
    return yield* Effect.promise(() =>
      channelsAnswer(params.workspaceId).catch((error: unknown) => errorAnswer(error, 'GET /api/anywhere/integrations/slack/:workspaceId/channels', 'slack')),
    );
  }),
);

const saveChannelRoute = HttpRouter.add(
  'POST',
  '/api/anywhere/integrations/slack/:workspaceId/channels',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = refuse(request, true);
    if (refused) return refused;
    const params = installParams({ ...(yield* HttpRouter.params), provider: 'slack' });
    if (HttpServerResponse.isHttpServerResponse(params)) return params;
    const body = parseJsonBody(yield* request.text.pipe(Effect.orElseSucceed(() => '')));
    return yield* Effect.promise(() =>
      saveChannelAnswer(params.workspaceId, body).catch((error: unknown) => errorAnswer(error, 'POST /api/anywhere/integrations/slack/:workspaceId/channels', 'slack')),
    );
  }),
);

/** PAN-8481: the body is exactly `{ inSharedPlaces }`. */
const saveQuestionsRoute = HttpRouter.add(
  'POST',
  '/api/anywhere/integrations/questions',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = refuse(request, true);
    if (refused) return refused;
    const body = parseJsonBody(yield* request.text.pipe(Effect.orElseSucceed(() => '')));
    const wanted = isRecord(body) && Object.keys(body).length === 1 ? body['inSharedPlaces'] : undefined;
    if (typeof wanted !== 'boolean') return json({ error: 'The body must be { "inSharedPlaces": true } or { "inSharedPlaces": false }', code: 'bad_request' }, 400);
    return yield* Effect.promise(() =>
      saveQuestionsInSharedPlaces(wanted).then(
        () => json({ questionsInSharedPlaces: wanted } satisfies QuestionPlacesResponse),
        (error: unknown) => errorAnswer(error, 'POST /api/anywhere/integrations/questions'),
      ),
    );
  }),
);

const CHANGE_SPACE_DEFAULTS = 'change the space defaults of this connection';

/** PAN-7720 FR-4: the connection's spaces, this machine's space map and the projects to choose from. */
async function spacesAnswer(workspaceId: string): Promise<HttpServerResponse.HttpServerResponse> {
  const cache = currentIntegrationInstalls();
  if (!cache) return json({ error: INTEGRATION_OFFLINE_MESSAGE, code: 'offline' }, 503);
  return onTargetMachine(cache, { provider: 'google-chat', workspaceId, what: CHANGE_SPACE_DEFAULTS }, async () => {
    const { spaces, truncated } = await listGoogleChatSpaces({ directory: currentDirectoryClient() }, workspaceId);
    const { spaceProjects } = (await loadConfigNoMigration()).config.integrations.googleChat;
    return json({ spaces, truncated, spaceProjects, projects: await registeredProjects() } satisfies GoogleChatSpacesResponse);
  });
}

async function saveSpaceAnswer(workspaceId: string, body: unknown): Promise<HttpServerResponse.HttpServerResponse> {
  const cache = currentIntegrationInstalls();
  if (!cache) return json({ error: INTEGRATION_OFFLINE_MESSAGE, code: 'offline' }, 503);
  const choice = projectChoiceOf(body, 'spaceId', GOOGLE_CHAT_SPACE_ID_RE);
  if (choice === null) return json({ error: 'The body must be { "spaceId": a Google Chat space id, "projectKey": a project key or null }', code: 'bad_request' }, 400);
  return onTargetMachine(cache, { provider: 'google-chat', workspaceId, what: CHANGE_SPACE_DEFAULTS }, async () =>
    (await refuseUnknownProject(choice.projectKey)) ??
    json({ spaceProjects: await saveGoogleChatSpaceProject(choice.id, choice.projectKey) } satisfies GoogleChatSpaceProjectsResponse));
}

const spacesRoute = HttpRouter.add(
  'GET',
  '/api/anywhere/integrations/google-chat/:workspaceId/spaces',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = refuse(request, false);
    if (refused) return refused;
    const params = installParams({ ...(yield* HttpRouter.params), provider: 'google-chat' });
    if (HttpServerResponse.isHttpServerResponse(params)) return params;
    return yield* Effect.promise(() =>
      spacesAnswer(params.workspaceId).catch((error: unknown) => errorAnswer(error, 'GET /api/anywhere/integrations/google-chat/:workspaceId/spaces', 'google-chat')),
    );
  }),
);

const saveSpaceRoute = HttpRouter.add(
  'POST',
  '/api/anywhere/integrations/google-chat/:workspaceId/spaces',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = refuse(request, true);
    if (refused) return refused;
    const params = installParams({ ...(yield* HttpRouter.params), provider: 'google-chat' });
    if (HttpServerResponse.isHttpServerResponse(params)) return params;
    const body = parseJsonBody(yield* request.text.pipe(Effect.orElseSucceed(() => '')));
    return yield* Effect.promise(() =>
      saveSpaceAnswer(params.workspaceId, body).catch((error: unknown) => errorAnswer(error, 'POST /api/anywhere/integrations/google-chat/:workspaceId/spaces', 'google-chat')),
    );
  }),
);

/** One `integration-allowlist` frame carries at most this many adds and this many removes (`MAX_ALLOWLIST_EDIT`). */
export const ALLOWLIST_EDIT_MAX = 50;
export const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
const INSTALLER_REFUSAL = 'The installer is always allowed and cannot be removed';

interface AllowlistEdit {
  readonly add: readonly IntegrationUser[];
  readonly remove: readonly string[];
}

/** D-9: the allowlist body, or the reason it is refused. Only `id` and `name` of an add entry go on. */
export function parseAllowlistEdit(body: unknown): AllowlistEdit | string {
  if (!isRecord(body) || !Array.isArray(body['add']) || !Array.isArray(body['remove'])) return 'The body must be { "add": [...], "remove": [...] }';
  const rawAdd: readonly unknown[] = body['add'];
  const rawRemove: readonly unknown[] = body['remove'];
  if (rawAdd.length > ALLOWLIST_EDIT_MAX || rawRemove.length > ALLOWLIST_EDIT_MAX) return `At most ${ALLOWLIST_EDIT_MAX} people can be added or removed at once`;
  if (rawAdd.length === 0 && rawRemove.length === 0) return 'Name at least one person to add or remove';
  const add: IntegrationUser[] = [];
  for (const entry of rawAdd) {
    if (!isRecord(entry)) return 'Each added person needs an id and a name';
    const { id, name } = entry;
    if (typeof id !== 'string' || !INTEGRATION_USER_ID_RE.test(id)) return 'An added person has an id that is not valid';
    if (typeof name !== 'string' || name.length === 0 || name.length > INTEGRATION_NAME_MAX_CHARS || CONTROL_CHARS.test(name)) {
      return `A name must be 1 to ${INTEGRATION_NAME_MAX_CHARS} characters with no control characters`;
    }
    add.push({ id, name });
  }
  const remove: string[] = [];
  for (const id of rawRemove) {
    if (typeof id !== 'string' || !INTEGRATION_USER_ID_RE.test(id)) return 'A removed person has an id that is not valid';
    remove.push(id);
  }
  return { add, remove };
}

async function installRows(views: readonly IntegrationInstallView[]): Promise<IntegrationInstallsResponse> {
  const { environmentId } = await ensureEnvironmentIdentity();
  return { installs: await rowsOf(views, environmentId) };
}

/** FR-4: one `integration-allowlist` frame; its `integration-installs` answer refills the installs cache. */
async function allowlistAnswer(provider: IntegrationProvider, workspaceId: string, edit: AllowlistEdit): Promise<HttpServerResponse.HttpServerResponse> {
  const cache = currentIntegrationInstalls();
  if (!cache) return json({ error: INTEGRATION_OFFLINE_MESSAGE, code: 'offline' }, 503);
  const install = await cache.get(provider, workspaceId);
  if (!install) return json({ error: UNKNOWN_INSTALL, code: 'unknown_install' }, 404);
  if (edit.remove.includes(install.installer.id)) return json({ error: INSTALLER_REFUSAL, code: 'bad_request' }, 400);
  const answer = await requestIntegration(currentDirectoryClient(), { type: 'integration-allowlist', provider, workspaceId, add: edit.add, remove: edit.remove });
  return json(await installRows(answer.installs));
}

const allowlistRoute = HttpRouter.add(
  'POST',
  '/api/anywhere/integrations/:provider/:workspaceId/allowlist',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = refuse(request, true);
    if (refused) return refused;
    const params = installParams(yield* HttpRouter.params);
    if (HttpServerResponse.isHttpServerResponse(params)) return params;
    const noPeople = refuseJiraPeople(params.provider);
    if (noPeople) return noPeople;
    const edit = parseAllowlistEdit(parseJsonBody(yield* request.text.pipe(Effect.orElseSucceed(() => ''))));
    if (typeof edit === 'string') return json({ error: edit, code: 'bad_request' }, 400);
    return yield* Effect.promise(() =>
      allowlistAnswer(params.provider, params.workspaceId, edit).catch((error: unknown) =>
        errorAnswer(error, 'POST /api/anywhere/integrations/:provider/:workspaceId/allowlist', params.provider),
      ),
    );
  }),
);

/** After a binding changed: no warning from the old one, and no issues read with the old identity. */
export function jiraBindingChanged(workspaceId: string | null): void {
  if (workspaceId !== null) currentJiraOAuthClient()?.forget(workspaceId);
  void getSharedIssueService().invalidateTracker('jira', { drop: true }).catch(() => console.warn('[integrations] jira issue cache not cleared'));
}

/** PAN-6924 D-16: the target machine is checked here before the frame, so the answer can name it. */
async function removeJira(workspaceId: string): Promise<HttpServerResponse.HttpServerResponse> {
  const cache = currentIntegrationInstalls();
  if (!cache) return json({ error: INTEGRATION_OFFLINE_MESSAGE, code: 'offline' }, 503);
  const install = await cache.get('jira', workspaceId);
  if (install !== null && install.environmentId !== (await ensureEnvironmentIdentity()).environmentId) {
    const label = directoryMachines().find((machine) => machine.environmentId === install.environmentId)?.label ?? null;
    return json({ error: `Only ${label ?? 'the machine this sign-in was made on'} can disconnect this Jira sign-in`, code: 'not_target_machine', targetLabel: label }, 409);
  }
  if (install !== null) await uninstallJira(cache, workspaceId);
  // The grant is gone from the directory, so the site that used it, if any, is disconnected here.
  const wasSelected = await markDisconnected(workspaceId);
  if (wasSelected) jiraBindingChanged(workspaceId);
  if (install === null && !wasSelected) return json({ error: UNKNOWN_INSTALL, code: 'unknown_install' }, 404);
  return json(await installRows(await cache.list()));
}

/** Returns only when the directory no longer has the grant; after a lost answer it reads the list again. */
async function uninstallJira(cache: IntegrationInstalls, workspaceId: string): Promise<void> {
  try {
    await requestIntegration(currentDirectoryClient(), { type: 'integration-uninstall', provider: 'jira', workspaceId });
  } catch (error) {
    if (!(error instanceof IntegrationRequestError) || (error.code !== 'timeout' && error.code !== 'unknown_install')) throw error;
    if ((await cache.get('jira', workspaceId, { fresh: true })) !== null) throw error;
  }
}

const JIRA_GRANT_RE = /^[0-9a-f]{64}$/;

interface JiraActivation {
  readonly workspaceId: string;
  readonly expectedPreviousId: string | null;
}

/** Exactly `{ workspaceId, expectedPreviousId }`; the second is the grant the caller saw on the site, or null. */
function activationOf(body: unknown): JiraActivation | null {
  if (!isRecord(body) || Object.keys(body).length !== 2) return null;
  const { workspaceId, expectedPreviousId } = body;
  if (typeof workspaceId !== 'string' || !JIRA_GRANT_RE.test(workspaceId)) return null;
  return isExpectedGrant(expectedPreviousId) ? { workspaceId, expectedPreviousId } : null;
}

export function isExpectedGrant(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && JIRA_GRANT_RE.test(value));
}

async function activateJira({ workspaceId, expectedPreviousId }: JiraActivation): Promise<HttpServerResponse.HttpServerResponse> {
  const cache = currentIntegrationInstalls();
  if (!cache) return json({ error: INTEGRATION_OFFLINE_MESSAGE, code: 'offline' }, 503);
  const view = await cache.get('jira', workspaceId, { fresh: true });
  if (view === null) return json({ error: 'This account has no such Jira sign-in', code: 'unknown_install' }, 404);
  if (view.environmentId !== (await ensureEnvironmentIdentity()).environmentId) {
    return json({ error: 'This Jira sign-in was made on another machine. Connect Jira from this one', code: 'not_target_machine' }, 409);
  }
  if (view.status !== 'active') return json({ error: 'This Jira sign-in no longer works. Connect Jira again', code: 'reconnect_required' }, 409);
  const site = view.jira === undefined ? null : canonicalJiraSite(view.jira.site);
  if (view.jira === undefined || site !== view.jira.site) return json({ error: 'overdeck.ai sent a Jira sign-in without a usable site', code: 'malformed_answer' }, 502);
  const account = await readAccount();
  if (account === null) return json({ error: INTEGRATION_OFFLINE_MESSAGE, code: 'offline' }, 503);
  await selectBinding(site, { cloudId: view.jira.cloudId, workspaceId, deviceId: account.deviceId }, expectedPreviousId);
  jiraBindingChanged(workspaceId);
  return json({ jiraBindings: jiraBindingsView() } satisfies JiraBindingsResponse);
}

const activateJiraRoute = HttpRouter.add(
  'POST',
  '/api/anywhere/integrations/jira/activate',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = refuse(request, true);
    if (refused) return refused;
    const activation = activationOf(parseJsonBody(yield* request.text.pipe(Effect.orElseSucceed(() => ''))));
    if (activation === null) return json({ error: 'The body must be { "workspaceId": …, "expectedPreviousId": … or null }', code: 'bad_request' }, 400);
    return yield* Effect.promise(() =>
      activateJira(activation).catch((error: unknown) => errorAnswer(error, 'POST /api/anywhere/integrations/jira/activate', 'jira')),
    );
  }),
);

const JIRA_ERROR_STATUS: Readonly<Record<JiraOAuthErrorCode, number>> = {
  bad_request: 400, not_allowed: 403, reconnect_required: 409, binding_changed: 409,
  offline: 503, dashboard_unavailable: 503, timeout: 504, unavailable: 502,
};

function jiraRequestError({ code, message }: Pick<JiraOAuthError, 'code' | 'message'>): HttpServerResponse.HttpServerResponse {
  return json({ error: message, code }, JIRA_ERROR_STATUS[code]);
}

/** Calls this process's own client, never `currentJiraOAuthTransport`, which could lead back to this route. */
async function jiraRequestAnswer(body: unknown): Promise<HttpServerResponse.HttpServerResponse> {
  let request: JiraOAuthRequest;
  try {
    request = parseJiraOAuthRequest(body);
  } catch (error) {
    return jiraRequestError(jiraOAuthErrorOf(error));
  }
  const client = isPeerDashboardProcess() ? null : currentJiraOAuthClient();
  if (client === null) return jiraRequestError({ code: 'offline', message: peerWords('This dashboard does not hold the Jira sign-in. Sign in to overdeck.ai on the main dashboard and try again.') });
  try {
    return json(await client.call(request));
  } catch (error) {
    return jiraRequestError(jiraOAuthErrorOf(error));
  }
}

const jiraRequestRoute = HttpRouter.add(
  'POST',
  '/api/anywhere/integrations/jira/request',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (channelOfRequest(request) !== null || !hasDashboardInternalToken(request)) {
      return jiraRequestError({ code: 'not_allowed', message: 'Only this machine\'s own Overdeck commands can make Jira requests here. Use the Overdeck dashboard instead.' });
    }
    const body = parseJsonBody(yield* request.text.pipe(Effect.orElseSucceed(() => '')));
    return yield* Effect.promise(() => jiraRequestAnswer(body));
  }),
);

async function uninstallAnswer(provider: IntegrationProvider, workspaceId: string): Promise<HttpServerResponse.HttpServerResponse> {
  if (provider === 'jira') return removeJira(workspaceId);
  const answer = await requestIntegration(currentDirectoryClient(), { type: 'integration-uninstall', provider, workspaceId });
  try {
    // A chat place stays tied, and would bring the yes back when the same account is connected again (PAN-8477).
    approvalGate.forgetWork(provider, workspaceId);
  } catch {
    console.warn(`[integrations] who may ask for work in ${provider} could not be deleted`);
  }
  return json(await installRows(answer.installs));
}

/** FR-5: `integration-uninstall` revokes the tokens and deletes the install, its allowlist and held events. */
const uninstallRoute = HttpRouter.add(
  'DELETE',
  '/api/anywhere/integrations/:provider/:workspaceId',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const refused = refuse(request, true);
    if (refused) return refused;
    const params = installParams(yield* HttpRouter.params);
    if (HttpServerResponse.isHttpServerResponse(params)) return params;
    return yield* Effect.promise(() =>
      uninstallAnswer(params.provider, params.workspaceId).catch((error: unknown) =>
        errorAnswer(error, 'DELETE /api/anywhere/integrations/:provider/:workspaceId', params.provider),
      ),
    );
  }),
);

export const anywhereIntegrationsRouteLayer = Layer.mergeAll(listRoute, installRoute, saveQuestionsRoute, membersRoute, channelsRoute, saveChannelRoute, spacesRoute, saveSpaceRoute, allowlistRoute, uninstallRoute, activateJiraRoute, jiraRequestRoute);
