/**
 * Client for the integration management routes (PAN-6528 WI-7a, FR-1): `/api/anywhere/integrations`
 * and its install, members, allowlist and uninstall routes, plus the Jira choices of this machine
 * (PAN-6924): which sign-in a site uses, and the API token that is checked before it is saved
 * (`/api/trackers/jira/token`, PAN-8217), and the channel defaults of a
 * Slack install (PAN-6603) and the space defaults of a Google Chat connection (PAN-7720), and the notices of
 * new channels and spaces (`/api/anywhere/chat-places`, PAN-7895). The wire types mirror
 * `src/dashboard/server/routes/anywhere-integrations.ts` (D-4). Every fetcher returns
 * `{ status, body }` (see anywhereApi.ts) so the panel can show the server's error text.
 */
import type { ChatPlaceNoticeRow, IntegrationInstallView, IntegrationProvider, IntegrationUser } from '@overdeck/contracts';

import { dashboardMutationJsonHeaders } from '../../../lib/wsTransport';
import type { AddPeopleTarget } from './addPeopleLink';
import { apiError, type ApiResult, isOk } from './anywhereApi';

export interface IntegrationInstallRow extends IntegrationInstallView {
  /** Where this install's events go. `label` is the directory's machine label, null when unknown. */
  readonly target: { readonly thisMachine: boolean; readonly label: string | null };
  /** PAN-6978: who a Jira sign-in of this machine belongs to, as Jira says now. Absent when not known; `installer` never names a Jira person. */
  readonly jiraPerson?: string;
}

export interface IntegrationRequestRow {
  readonly at: number;
  readonly deliveryId: string;
  readonly provider: string;
  readonly installationId: string;
  readonly action: string;
  readonly disposition: 'run' | 'dashboard';
  readonly actorId: string;
  readonly subject: { readonly tracker: string; readonly ref: string; readonly url: string | null } | null;
}

export interface IntegrationsResponse {
  readonly directory: { readonly signedIn: boolean; readonly state: 'off' | 'connecting' | 'online' | 'refused' };
  readonly environmentId: string;
  /** null when the list could not be read; installsError then says why. */
  readonly installs: readonly IntegrationInstallRow[] | null;
  readonly installsError: { readonly code: string; readonly message: string } | null;
  /** Newest first, at most 100. */
  readonly requests: readonly IntegrationRequestRow[];
  /** `slack` is absent only in the answer of a server older than PAN-6603, `googleChat` in one older than PAN-7720. */
  readonly delegation: { readonly linear: boolean; readonly slack?: boolean; readonly googleChat?: boolean };
  /** Questions of agents show in the chats and issues that their work came from; absent in the answer of a server older than PAN-8481. */
  readonly questionsInSharedPlaces?: boolean;
  /** The ids of the Slack workspaces that were connected without the right to react; absent in the answer of a server older than PAN-8485. */
  readonly slackWithoutReactions?: readonly string[];
  /** Whether overdeck.ai offers the Jira sign-in; `unknown` while signed out or not yet checked. */
  readonly jiraSignIn: 'available' | 'unavailable' | 'unknown';
  /** Which sign-in each Jira site uses on this machine; null when the local file cannot be read. */
  readonly jiraBindings: JiraBindingsView | null;
}

export interface JiraBindingsView {
  readonly defaultSite: string | null;
  /** `workspaceId` is null for a disconnected site. `refused`: Jira refused the last call with the sign-in. */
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
  /** PAN-7895: the Slack channel or Google Chat space whose people these are; absent for the whole list. */
  readonly place?: { readonly id: string; readonly name: string | null };
}

export interface SlackChannelsResponse {
  readonly channels: ReadonlyArray<{ readonly id: string; readonly name: string; readonly isPrivate: boolean }>;
  readonly truncated: boolean;
  /** Channel id to project key: the whole map of the machine, which can name channels that are not listed. */
  readonly channelProjects: Readonly<Record<string, string>>;
  readonly projects: ReadonlyArray<{ readonly key: string; readonly name: string }>;
}

export interface SlackChannelProjectsResponse {
  readonly channelProjects: Readonly<Record<string, string>>;
}

export interface GoogleChatSpacesResponse {
  /** By name; `name` is null for a space without one. */
  readonly spaces: ReadonlyArray<{ readonly id: string; readonly name: string | null }>;
  readonly truncated: boolean;
  /** Space id to project key: the whole map of the machine, which can name spaces that are not listed. */
  readonly spaceProjects: Readonly<Record<string, string>>;
  readonly projects: ReadonlyArray<{ readonly key: string; readonly name: string }>;
}

export interface GoogleChatSpaceProjectsResponse {
  readonly spaceProjects: Readonly<Record<string, string>>;
}

/** How each provider is written in the panel. */
export const PROVIDER_NAMES: Readonly<Record<IntegrationProvider, string>> = { linear: 'Linear', slack: 'Slack', github: 'GitHub', jira: 'Jira', rally: 'Rally', 'google-chat': 'Google Chat' };

export const INTEGRATIONS_QUERY_KEY = ['anywhere-integrations'] as const;
export const CHAT_PLACES_QUERY_KEY = ['anywhere-chat-places'] as const;

/** Thrown by `loadIntegrations`; `status` lets the panel tell a 403 from other failures. */
export class IntegrationsLoadError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'IntegrationsLoadError';
  }
}

async function readResult<T>(response: Response): Promise<ApiResult<T>> {
  const body = (await response.json().catch(() => null)) as T | { error?: string } | null;
  return { status: response.status, body };
}

async function send<T>(method: 'POST' | 'DELETE', path: string, body?: unknown): Promise<ApiResult<T>> {
  return readResult(
    await fetch(path, {
      method,
      headers: await dashboardMutationJsonHeaders(),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}

const enc = encodeURIComponent;

function installPath(provider: string, workspaceId: string): string {
  return `/api/anywhere/integrations/${enc(provider)}/${enc(workspaceId)}`;
}

/** `fresh` asks the directory again instead of reading this machine's cache (D-3). */
export async function fetchIntegrations(fresh: boolean): Promise<ApiResult<IntegrationsResponse>> {
  return readResult(await fetch(fresh ? '/api/anywhere/integrations?fresh=1' : '/api/anywhere/integrations'));
}

/** Query function for `INTEGRATIONS_QUERY_KEY`: the cached view, or a thrown `IntegrationsLoadError`. */
export async function loadIntegrations(): Promise<IntegrationsResponse> {
  const result = await fetchIntegrations(false);
  if (!isOk(result)) throw new IntegrationsLoadError(result.status, apiError(result));
  return result.body;
}

/** PAN-7697: the day on which overdeck.ai deletes an install that needs a new sign-in; null while it works, and from an older directory. */
export function deletionDay(install: Pick<IntegrationInstallRow, 'status' | 'deletesAt'>): string | null {
  if (install.status === 'active' || install.deletesAt === undefined) return null;
  return new Date(install.deletesAt).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
}

/** Install or reconnect: a single-use URL that opens the provider's approval page. */
export function startInstall(provider: 'linear' | 'slack' | 'jira' | 'google-chat'): Promise<ApiResult<IntegrationInstallUrlResponse>> {
  return send('POST', '/api/anywhere/integrations/install', { provider });
}

/** Whether questions of agents show in shared chats and issues. */
export function saveQuestionPlaces(inSharedPlaces: boolean): Promise<ApiResult<{ readonly questionsInSharedPlaces: boolean }>> {
  return send('POST', '/api/anywhere/integrations/questions', { inSharedPlaces });
}

export function uninstallIntegration(provider: string, workspaceId: string): Promise<ApiResult<IntegrationInstallsResponse>> {
  return send('DELETE', installPath(provider, workspaceId));
}

/** Makes a Jira sign-in the one its site uses here; `expectedPreviousId` is the one shown before, or null. */
export function activateJira(workspaceId: string, expectedPreviousId: string | null): Promise<ApiResult<JiraBindingsResponse>> {
  return send('POST', '/api/anywhere/integrations/jira/activate', { workspaceId, expectedPreviousId });
}

/** The Jira fields of `tracker_keys`; the token is masked. */
export interface JiraTokenKeys {
  readonly jira?: string;
  readonly jira_email?: string;
  readonly jira_base_url?: string;
}

/** Tries a token at Jira and saves it when Jira accepts it; `token: null` is the saved one. A refusal can name its `field`. */
export function saveJiraToken(request: { readonly site: string; readonly email: string; readonly token: string | null; readonly expectedPreviousId: string | null }): Promise<ApiResult<{ readonly site: string; readonly name: string | null; readonly keys: JiraTokenKeys }>> {
  return send('POST', '/api/trackers/jira/token', request);
}

export function setAllowlist(
  provider: string,
  workspaceId: string,
  edit: { readonly add: readonly IntegrationUser[]; readonly remove: readonly string[] },
): Promise<ApiResult<IntegrationInstallsResponse>> {
  return send('POST', `${installPath(provider, workspaceId)}/allowlist`, edit);
}

/** With `place`, only the people of that Slack channel or Google Chat space. */
export async function fetchMembers(provider: string, workspaceId: string, place: string | null): Promise<ApiResult<IntegrationMembersResponse>> {
  const query = place === null ? '' : `?place=${enc(place)}`;
  return readResult(await fetch(`${installPath(provider, workspaceId)}/members${query}`));
}

export async function fetchSlackChannels(workspaceId: string): Promise<ApiResult<SlackChannelsResponse>> {
  return readResult(await fetch(`${installPath('slack', workspaceId)}/channels`));
}

/** Sets a channel's default project; null clears it. */
export function setSlackChannelProject(workspaceId: string, channelId: string, projectKey: string | null): Promise<ApiResult<SlackChannelProjectsResponse>> {
  return send('POST', `${installPath('slack', workspaceId)}/channels`, { channelId, projectKey });
}

export async function fetchGoogleChatSpaces(workspaceId: string): Promise<ApiResult<GoogleChatSpacesResponse>> {
  return readResult(await fetch(`${installPath('google-chat', workspaceId)}/spaces`));
}

/** Sets a space's default project; null clears it. */
export function setGoogleChatSpaceProject(workspaceId: string, spaceId: string, projectKey: string | null): Promise<ApiResult<GoogleChatSpaceProjectsResponse>> {
  return send('POST', `${installPath('google-chat', workspaceId)}/spaces`, { spaceId, projectKey });
}

/** Query function for `CHAT_PLACES_QUERY_KEY`. It throws on a failure, so the rows of the last answer stay; an older server has none. */
export async function fetchChatPlaces(signal?: AbortSignal): Promise<readonly ChatPlaceNoticeRow[]> {
  const result = await readResult<{ places: ChatPlaceNoticeRow[] }>(await fetch('/api/anywhere/chat-places', { signal }));
  if (result.status === 404) return [];
  if (!isOk(result)) throw new Error(apiError(result));
  return Array.isArray(result.body.places) ? result.body.places : [];
}

/** Ends the notice of a place; no error when there is none. */
export function endChatPlace({ provider, workspaceId, place }: AddPeopleTarget): Promise<ApiResult<{ ok: true }>> {
  return send('POST', '/api/anywhere/chat-places/done', { provider, workspaceId, place });
}
