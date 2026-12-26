/**
 * Jira calls for connected Cloud sites, made by the primary dashboard (PAN-6924, PRD WI-5 steps 3-4,
 * D-2, D-8).
 *
 * Only the primary holds the overdeck.ai socket and the token cache, so it is the one process that
 * talks to Atlassian. `call` takes a request `parseJiraOAuthRequest` accepts and, in order:
 *
 * 1. finds the site that selected the grant, and checks that the grant is this account's, active, and
 *    made for this machine. A binding alone never gives access;
 * 2. gets an access token through the shared `IntegrationTokens`, unchanged (D-15);
 * 3. checks the binding and the signed-in device again, because either may have changed meanwhile;
 * 4. sends the request to api.atlassian.com, follows no redirect and gives up after 30 s.
 *
 * Only a 401 asks for a new token, once; a second 401 asks for a reconnect. A 403 and every other
 * status go back as they are: `JiraRestApi` owns the 429 loop and the status mapping. A write whose
 * answer was lost is never sent again here.
 *
 * Signing in again to the same overdeck.ai account gives a new device id. The grant's id covers the
 * account, so finding it active for this machine in a fresh list proves the account is the same, and
 * the binding takes the new device id (D-8).
 *
 * The last outcome per grant is kept in memory for the tracker status. No token, path, query or
 * provider text reaches an error message, a log line or that record.
 *
 * `personName` (PAN-6978) reads the display name Jira gives for this machine's own active grant,
 * selected or not, so overdeck.ai can keep no name or account id at rest. It caches the answer in
 * memory only, per grant, and never writes `outcomes`.
 */
import type { IntegrationInstallView } from '@overdeck/contracts';
import type { AccountRecord } from '../../../lib/account/store.js';
import { NetworkPausedError } from '../../../lib/network/network-call.js';
import { outboundCall } from '../../../lib/network/outbound.js';
import { RequestTimeLimitError, withRequestLimit } from '../../../lib/time-limit.js';
import { jiraBindingsSnapshot, updateBindingDevice, type JiraSelectedBinding } from '../../../lib/tracker/jira-bindings.js';
import { JiraOAuthError, type JiraOAuthReply, type JiraOAuthRequest } from '../../../lib/tracker/jira-request.js';
import type { IntegrationInstalls } from './integration-installs.js';
import { IntegrationRequestError } from './integration-requests.js';
import { type IntegrationTokens, ProviderUnauthorizedError } from './integration-tokens.js';

export const JIRA_OAUTH_TIMEOUT_MS = 30_000;
/** How long a read name is trusted. */
export const PERSON_TTL_MS = 600_000;
/** How long a failed read is trusted before it is tried again. */
export const PERSON_RETRY_MS = 60_000;
/** How long a caller waits for a name before it gives up on this call. */
export const PERSON_WAIT_MS = 4_000;
const API_BASE = 'https://api.atlassian.com/ex/jira/';
/** Control characters, which a display name never legitimately carries. */
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/g;
const PERSON_NAME_MAX_CHARS = 128;

/** What the last call with a grant showed. */
export type JiraCallOutcome = 'ok' | 'needs_reconnect' | 'no_permission' | 'unavailable';

export interface JiraOAuthDeps {
  readonly tokens: Pick<IntegrationTokens, 'withToken'>;
  readonly installs: Pick<IntegrationInstalls, 'get'>;
  readAccount(): Promise<Pick<AccountRecord, 'deviceId'> | null>;
  environmentId(): Promise<string>;
  readonly fetch: typeof fetch;
}

const reconnect = (): JiraOAuthError => new JiraOAuthError('reconnect_required', 'This Jira connection no longer works. Reconnect Jira under Settings → Tracker Keys.');
const changed = (): JiraOAuthError => new JiraOAuthError('binding_changed', 'The Jira connection changed while this request was waiting. Try again.');
const signedOut = (): JiraOAuthError => new JiraOAuthError('offline', 'This machine is signed out of overdeck.ai, which keeps the Jira sign-in. Sign in under Settings → Tracker Keys.');

interface PersonEntry {
  readonly installedAt: number;
  name: Promise<string | null>;
  expiresAt: number;
}

export class JiraOAuthClient {
  private readonly outcomes = new Map<string, JiraCallOutcome>();
  private readonly persons = new Map<string, PersonEntry>();

  constructor(private readonly deps: JiraOAuthDeps) {}

  /** The registered `JiraOAuthTransport`; the dashboard's request route calls it too. */
  readonly call = async (request: JiraOAuthRequest): Promise<JiraOAuthReply> => {
    const { workspaceId } = request;
    try {
      const reply = await this.send(request);
      const unavailable = reply.status === 429 || reply.status >= 500;
      this.outcomes.set(workspaceId, reply.status === 403 ? 'no_permission' : unavailable ? 'unavailable' : 'ok');
      return reply;
    } catch (error) {
      const known = jiraOAuthErrorOf(error);
      if (known.code === 'reconnect_required') this.outcomes.set(workspaceId, 'needs_reconnect');
      else if (known.code !== 'binding_changed') this.outcomes.set(workspaceId, 'unavailable');
      throw known;
    }
  };

  lastOutcome(workspaceId: string): JiraCallOutcome | null {
    return this.outcomes.get(workspaceId) ?? null;
  }

  /** Forgets a grant's outcome and cached name, so a reconnected or removed one does not keep an old one. */
  forget(workspaceId: string): void {
    this.outcomes.delete(workspaceId);
    this.persons.delete(workspaceId);
  }

  /**
   * The display name Jira gives for this machine's own active grant, selected or not; null for any
   * other install, or when Jira has not said within PERSON_WAIT_MS. overdeck.ai keeps no name
   * (PAN-6978), and this one stays in memory.
   */
  async personName(view: IntegrationInstallView): Promise<string | null> {
    if (view.provider !== 'jira' || view.jira === undefined || view.status !== 'active') return null;
    let environmentId: string;
    try {
      environmentId = await this.deps.environmentId();
    } catch {
      return null;
    }
    if (view.environmentId !== environmentId) return null;
    const { workspaceId, installedAt, jira } = view;
    const { name } = this.personEntry(workspaceId, installedAt, jira.cloudId);
    return new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => resolve(null), PERSON_WAIT_MS);
      name.then(
        (value) => { clearTimeout(timer); resolve(value); },
        () => { clearTimeout(timer); resolve(null); },
      );
    });
  }

  /** The cached read for `workspaceId`, reused while `installedAt` matches and it has not expired. */
  private personEntry(workspaceId: string, installedAt: number, cloudId: string): PersonEntry {
    const cached = this.persons.get(workspaceId);
    if (cached !== undefined && cached.installedAt === installedAt && Date.now() < cached.expiresAt) return cached;
    const entry: PersonEntry = { installedAt, name: Promise.resolve(null), expiresAt: Infinity };
    entry.name = this.readPersonName(workspaceId, cloudId).then((name) => {
      entry.expiresAt = Date.now() + (name === null ? PERSON_RETRY_MS : PERSON_TTL_MS);
      return name;
    });
    this.persons.set(workspaceId, entry);
    return entry;
  }

  /** Never rejects: any status but 200, bad JSON, an empty name or any error gives null. */
  private async readPersonName(workspaceId: string, cloudId: string): Promise<string | null> {
    try {
      const reply = await this.deps.tokens.withToken('jira', workspaceId, ({ accessToken }) =>
        this.fetch({ workspaceId, method: 'GET', path: '/rest/api/3/myself' }, cloudId, accessToken));
      if (reply.status !== 200) return null;
      const data: unknown = JSON.parse(reply.body);
      if (typeof data !== 'object' || data === null) return null;
      const { displayName } = data as Record<string, unknown>;
      if (typeof displayName !== 'string') return null;
      const cleaned = displayName.replace(CONTROL_CHARS_RE, '').trim().slice(0, PERSON_NAME_MAX_CHARS);
      return cleaned.length > 0 ? cleaned : null;
    } catch {
      return null;
    }
  }

  private async send(request: JiraOAuthRequest): Promise<JiraOAuthReply> {
    const { workspaceId } = request;
    const binding = await this.usable(workspaceId);
    return this.deps.tokens.withToken('jira', workspaceId, async ({ accessToken }) => {
      const account = await this.deps.readAccount();
      // No await between this check and the request: a disconnect or an account switch always wins.
      const now = selectedBinding(workspaceId);
      if (now === null || now.cloudId !== binding.cloudId || now.deviceId !== account?.deviceId) throw changed();
      return this.fetch(request, now.cloudId, accessToken);
    });
  }

  /** The binding that selected this grant, once the grant is known to be active and made for this machine. */
  private async usable(workspaceId: string): Promise<JiraSelectedBinding> {
    const binding = selectedBinding(workspaceId);
    if (binding === null) throw changed();
    const account = await this.deps.readAccount();
    if (account === null) throw signedOut();
    const sameDevice = binding.deviceId === account.deviceId;
    const view = await this.deps.installs.get('jira', workspaceId, { fresh: !sameDevice });
    if (view === null || !isUsable(view, binding, await this.deps.environmentId())) throw reconnect();
    if (!sameDevice) await updateBindingDevice(workspaceId, account.deviceId);
    return binding;
  }

  private async fetch(request: JiraOAuthRequest, cloudId: string, accessToken: string): Promise<JiraOAuthReply> {
    try {
      return await withRequestLimit('Jira OAuth request', JIRA_OAUTH_TIMEOUT_MS, (signal) => outboundCall(API_BASE, { signal, write: request.method !== 'GET' }, async () => {
        const response = await this.deps.fetch(`${API_BASE}${encodeURIComponent(cloudId)}${request.path}`, {
          method: request.method,
          redirect: 'manual',
          signal,
          headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
          ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
        });
        const { status } = response;
        const body = status >= 200 && status < 300 ? await response.text() : '';
        if (status === 401) throw new ProviderUnauthorizedError();
        // 0 is an opaque redirect; undici reports the 3xx itself.
        if (status === 0 || (status >= 300 && status < 400)) throw new JiraOAuthError('unavailable', 'Jira answered with a redirect, which was not followed.');
        return { status, retryAfter: response.headers.get('Retry-After'), body };
      }));
    } catch (error) {
      if (error instanceof ProviderUnauthorizedError || error instanceof JiraOAuthError) throw error;
      if (error instanceof RequestTimeLimitError) throw new JiraOAuthError('timeout', `Jira did not answer within ${JIRA_OAUTH_TIMEOUT_MS / 1000} s.`, error);
      if (error instanceof NetworkPausedError) throw new JiraOAuthError('unavailable', 'Jira was not asked: the network is unavailable or spared.', error);
      throw new JiraOAuthError('unavailable', request.method === 'GET'
        ? 'Jira could not be reached.'
        : 'The connection to Jira was lost, so it is not known whether the change was made. It was not sent again; check the issue in Jira first.');
    }
  }
}

function isUsable(view: IntegrationInstallView, binding: JiraSelectedBinding, environmentId: string): boolean {
  return view.status === 'active' && view.environmentId === environmentId && view.jira?.cloudId === binding.cloudId;
}

function selectedBinding(workspaceId: string): JiraSelectedBinding | null {
  for (const entry of Object.values(jiraBindingsSnapshot().sites)) {
    if (entry.state === 'selected' && entry.workspaceId === workspaceId) return entry;
  }
  return null;
}

/** Every failure as a `JiraOAuthError` with a fixed text; what the directory said is named by its code only. */
export function jiraOAuthErrorOf(error: unknown): JiraOAuthError {
  if (error instanceof JiraOAuthError) return error;
  if (error instanceof ProviderUnauthorizedError) return reconnect();
  if (error instanceof IntegrationRequestError) {
    switch (error.code) {
      case 'unknown_install':
      case 'reconnect_required':
      case 'not_target_machine':
      case 'unknown_machine':
        return reconnect();
      case 'offline':
      case 'unauthorized':
        return new JiraOAuthError('offline', 'The dashboard is not connected to overdeck.ai, which keeps the Jira sign-in. Try again when it is back online.');
      default:
        return new JiraOAuthError('unavailable', 'overdeck.ai could not give a Jira access token. Try again in a minute.');
    }
  }
  return new JiraOAuthError('unavailable', 'The Jira request failed inside Overdeck.');
}

let current: JiraOAuthClient | null = null;

export function setJiraOAuthClient(client: JiraOAuthClient | null): void {
  current = client;
}

/** The primary's client; null in every other process and while signed-in services are stopped. */
export function currentJiraOAuthClient(): JiraOAuthClient | null {
  return current;
}
