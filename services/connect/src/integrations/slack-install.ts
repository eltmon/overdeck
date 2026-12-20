/**
 * The Slack host of the IntegrationInstall Durable Object (PRD PAN-6141 WI-5, WI-6). Web APIs only;
 * index.ts wraps it in the `cloudflare:workers` class and picks it with `installHostFor`.
 *
 * One instance per Slack workspace, keyed `INSTALLS.idFromName("slack:" + teamId)`. It extends
 * `InstallHostBase` (install-base.ts), which owns the record, ownership, the allowlist and the dedupe
 * table; this class adds what is Slack's own:
 *
 * - `/install` stores the bot token only as AES-256-GCM ciphertext bound to `slack:<team>:access`,
 *   with no expiry and no refresh token (token rotation stays off).
 * - `/token` hands the target machine the bot token with a one-hour lease (D-9). `forceRefresh`
 *   asks `auth.test`: a dead token marks the install `reconnect`; an unreachable Slack answers 502
 *   and changes nothing.
 * - `/uninstall` calls `apps.uninstall` when asked to revoke (D-12).
 * - `/revoked` (a signed `app_uninstalled` or bot `tokens_revoked`, D-10) deletes the install unless
 *   the event is older than it.
 * - `slack_threads` holds the bound threads (D-18); `wipe()` empties it with the rest.
 * - `/event` (WI-6) answers before any Slack call (NFR-3): it checks the install, drops a thread
 *   reply in a thread Overdeck is not working in, dedupes by message (D-4), authorizes the actor,
 *   forwards the sealed version 2 envelope to the account DO, binds the thread, and only then posts
 *   the fixed status line inside `ctx.waitUntil`.
 * - `/expired` posts the 24-hour notice into the thread its key names.
 *
 * `/token`, `/status`, `/allowlist` and `/uninstall` answer 404 `unknown_install` unless the caller's
 * `HDR_ACCOUNT_DO` names the owning account DO. Logs carry outcome codes only.
 */
import type { DelegationEnvelopeV2, SlackInbound } from '../../../../packages/contracts/src/factory-bridge.ts';
import { parseSlackThreadKey, readSlackEvent, slackThreadKey } from '../../../../packages/contracts/src/factory-bridge.ts';
import type { Deps, Env, SlackConfig } from '../env.ts';
import { HDR_ACCOUNT_DO, HDR_PROVIDER, INSTALL_PATHS, INTERNAL, parseSlackConfig } from '../env.ts';
import { json } from '../http.ts';
import { bytesToBase64 } from '../inbox.ts';
import { logFrame } from '../log.ts';
import type { InstallRow } from './install-base.ts';
import {
  aad,
  ACCOUNT_DO_ID_RE,
  BadRequest,
  field,
  ID_RE,
  InstallHostBase,
  name,
  parseJsonObject,
  readAnswer,
  readBody,
  secret,
  user,
} from './install-base.ts';
import type { IntegrationInstallHost } from './install.ts';
import type { JiraInstallHost } from './jira-install.ts';
import type { SlackApiContext } from './slack-api.ts';
import {
  escapeSlack,
  isDeadToken,
  postSlackEphemeral,
  postSlackMessage,
  SlackApiError,
  SlackUnavailable,
  slackTokenAlive,
  uninstallSlackApp,
} from './slack-api.ts';
import type { TokenKeySet } from './token-crypto.ts';
import { decryptToken, encryptToken, parseTokenKeys } from './token-crypto.ts';

const PROVIDER = 'slack';

/** D-9: how long a handed-out bot token is good for on the machine. */
export const SLACK_TOKEN_LEASE_MS = 3_600_000;

export const SLACK_THREADS_SCHEMA = 'CREATE TABLE IF NOT EXISTS slack_threads (key TEXT PRIMARY KEY, at INTEGER NOT NULL)';
/** D-18: a bound thread is forgotten this long after its last forwarded message. */
export const SLACK_THREAD_TTL_MS = 30 * 86_400_000;
/** D-18: at most this many bound threads per workspace; the newest are kept. */
export const SLACK_THREADS_MAX = 5_000;

/** FR-8 and FR-10: the fixed texts the Worker posts in Slack. Labels are passed through escapeSlack first. */
export const SLACK_STATUS_TEXT = {
  refused: (installerId: string) =>
    `Only people on this workspace's Overdeck allowlist can use Overdeck here. Ask <@${installerId}> to add you in Overdeck Settings → Anywhere → Integrations.`,
  starting: (label: string) => `Starting on ${label}.`,
  queuedStart: (label: string) => `Queued: ${label} is offline. Work starts when it reconnects, within 24 hours.`,
  queuedReply: (label: string) => `Queued: ${label} is offline. Your message is delivered when it reconnects.`,
  full: (label: string) => `Overdeck's queue for ${label} is full, so this was not delivered. Try again later.`,
  unknownMachine: 'The machine this workspace was installed for is no longer signed in. Reinstall Overdeck from Settings → Anywhere → Integrations.',
  expired: (label: string) => `${label} did not reconnect within 24 hours, so nothing ran. Mention Overdeck again once it is online.`,
} as const;

/** Used in a status text when the account DO's answer names no machine label. */
const FALLBACK_LABEL = 'the target machine';

/** Where a post goes: a normal message, or one only `user` sees. */
type SlackPost =
  | { readonly kind: 'message'; readonly channel: string; readonly threadTs: string | null; readonly text: string }
  | { readonly kind: 'ephemeral'; readonly channel: string; readonly user: string; readonly threadTs: string | null; readonly text: string };

interface Slack {
  readonly config: SlackConfig;
  readonly keys: TokenKeySet;
  readonly api: SlackApiContext;
}

/** Slack's or Jira's host for a request that names it, created on first use; Linear's host for everything else. */
export function installHostFor(
  req: Request,
  linear: IntegrationInstallHost,
  slack: () => SlackInstallHost,
  jira: () => JiraInstallHost,
): IntegrationInstallHost | SlackInstallHost | JiraInstallHost {
  const provider = req.headers.get(HDR_PROVIDER);
  if (provider === 'jira') return jira();
  return provider === 'slack' ? slack() : linear;
}

export class SlackInstallHost extends InstallHostBase {
  protected readonly provider = PROVIDER;

  constructor(ctx: DurableObjectState, env: Env, deps: Deps) {
    super(ctx, env, deps);
    ctx.storage.sql.exec(SLACK_THREADS_SCHEMA);
  }

  async fetch(req: Request): Promise<Response> {
    const { pathname } = new URL(req.url);
    if (req.method !== 'POST') return json({ error: 'not_found' }, 404);
    const slack = this.slack();
    if (slack === null) return json({ error: 'integration_not_configured' }, 503);
    try {
      switch (pathname) {
        case INSTALL_PATHS.install: return await this.install(slack, await readBody(req));
        case INSTALL_PATHS.token: return await this.token(slack, req.headers.get(HDR_ACCOUNT_DO), await readBody(req));
        case INSTALL_PATHS.status: return this.status(req.headers.get(HDR_ACCOUNT_DO));
        case INSTALL_PATHS.allowlist: return this.allowlist(req.headers.get(HDR_ACCOUNT_DO), await readBody(req));
        case INSTALL_PATHS.uninstall: return await this.uninstall(slack, req.headers.get(HDR_ACCOUNT_DO), await readBody(req));
        case INSTALL_PATHS.revoked: return await this.revoked(await readBody(req));
        case INSTALL_PATHS.event: return await this.event(slack, await readBody(req));
        case INSTALL_PATHS.expired: return this.expired(slack, await readBody(req));
        default: return json({ error: 'not_found' }, 404);
      }
    } catch (err) {
      if (err instanceof BadRequest) return json({ error: 'bad_request' }, 400);
      logFrame(`slack-install${pathname}`, null, 'internal_error');
      return json({ error: 'internal_error' }, 500);
    }
  }

  /** Also empties the bound threads. */
  protected override wipe(): void {
    super.wipe();
    this.ctx.storage.sql.exec('DELETE FROM slack_threads');
  }

  private async install(slack: Slack, body: Record<string, unknown>): Promise<Response> {
    const accountDoId = field(body, 'accountDoId', ACCOUNT_DO_ID_RE);
    const environmentId = field(body, 'environmentId', ID_RE);
    const workspaceId = field(body, 'workspaceId', ID_RE);
    const workspaceName = name(body['workspaceName']);
    const appUserId = field(body, 'appUserId', ID_RE);
    const installer = user(body['installer']);
    const accessToken = secret(body['accessToken']);

    const previous = this.row();
    if (previous !== null && previous.account_do_id !== accountDoId) {
      // D-6140-13: another overdeck.ai account replaces the install; the allowlist resets, and so do
      // the threads the previous account's machine was working in.
      await this.callAccount(previous.account_do_id, INTERNAL.integrationRemoved, { provider: PROVIDER, workspaceId: previous.workspace_id });
      this.ctx.storage.sql.exec('DELETE FROM allowlist');
      this.ctx.storage.sql.exec('DELETE FROM slack_threads');
    }
    const now = this.deps.now();
    const accessCt = await encryptToken(slack.keys, accessToken, aad(PROVIDER, workspaceId, 'access'), this.deps.randomBytes);
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO install (id, provider, workspace_id, workspace_name, account_do_id, environment_id, app_user_id,
         installer_id, installer_name, status, access_ct, access_expires_at, refresh_ct, installed_at, updated_at)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, NULL, NULL, ?, ?)`,
      PROVIDER, workspaceId, workspaceName, accountDoId, environmentId, appUserId,
      installer.id, installer.name, accessCt, now, now,
    );
    // The installer is always allowed (D-6140-12), so it never also sits in the allowlist.
    this.ctx.storage.sql.exec('DELETE FROM allowlist WHERE user_id = ?', installer.id);
    await this.callAccount(accountDoId, INTERNAL.integrationInstalled, {
      provider: PROVIDER, workspaceId, workspaceName, environmentId, installedAt: now,
    });
    logFrame('slack-install', environmentId, previous === null ? 'installed' : 'reinstalled');
    return json({ ok: true });
  }

  private async token(slack: Slack, caller: string | null, body: Record<string, unknown>): Promise<Response> {
    const environmentId = field(body, 'environmentId', ID_RE);
    const forceRefresh = body['forceRefresh'] === true;
    const row = this.owned(caller);
    if (row === null) return json({ error: 'unknown_install' }, 404);
    if (row.environment_id !== environmentId) return json({ error: 'not_target_machine' }, 403);
    const result = await this.currentToken(slack, forceRefresh);
    // The install may have been replaced or moved while auth.test was in flight: check again.
    const after = this.owned(caller);
    if (after === null) return json({ error: 'unknown_install' }, 404);
    if (after.environment_id !== environmentId) return json({ error: 'not_target_machine' }, 403);
    if (result.ok) {
      return json({ accessToken: result.accessToken, expiresAt: this.deps.now() + SLACK_TOKEN_LEASE_MS, appUserId: after.app_user_id });
    }
    return json({ error: result.error }, result.error === 'reconnect_required' ? 409 : result.error === 'unknown_install' ? 404 : 502);
  }

  /**
   * The bot token, re-encrypted under the newest key when it was read with an older one. With
   * `forceRefresh` it is checked with `auth.test` first (D-9).
   */
  protected async currentToken(
    slack: Slack,
    forceRefresh: boolean,
  ): Promise<{ ok: true; accessToken: string } | { ok: false; error: 'unknown_install' | 'reconnect_required' | 'upstream_unavailable' }> {
    const row = this.row();
    if (row === null) return { ok: false, error: 'unknown_install' };
    if (row.status !== 'active' || row.access_ct === null) return { ok: false, error: 'reconnect_required' };
    const access = await decryptToken(slack.keys, row.access_ct, aad(PROVIDER, row.workspace_id, 'access'));
    if (access.stale) await this.reEncryptAccess(slack, row, access.plaintext);
    if (!forceRefresh) return { ok: true, accessToken: access.plaintext };
    let alive: boolean;
    try {
      alive = await slackTokenAlive(slack.api, access.plaintext);
    } catch (err) {
      if (!(err instanceof SlackUnavailable)) throw err;
      logFrame('slack-token', row.environment_id, 'upstream_unavailable');
      return { ok: false, error: 'upstream_unavailable' };
    }
    if (alive) return { ok: true, accessToken: access.plaintext };
    await this.markReconnect(row);
    return { ok: false, error: 'reconnect_required' };
  }

  /**
   * Slack calls the bot token dead: keep the record and allowlist, clear the ciphertext and tell the
   * account's machines. A row replaced since `row` was read is left alone.
   */
  protected async markReconnect(row: InstallRow): Promise<void> {
    this.ctx.storage.sql.exec(
      `UPDATE install SET status = 'reconnect', access_ct = NULL, updated_at = ? WHERE id = 1 AND account_do_id = ? AND installed_at = ?`,
      this.deps.now(),
      row.account_do_id,
      row.installed_at,
    );
    logFrame('slack-token', row.environment_id, 'reconnect');
    try {
      await this.callAccount(row.account_do_id, INTERNAL.integrationNotify, {});
    } catch {
      logFrame('slack-token', row.environment_id, 'notify_failed');
    }
  }

  private async uninstall(slack: Slack, caller: string | null, body: Record<string, unknown>): Promise<Response> {
    const environmentId = body['environmentId'];
    if (environmentId !== null && (typeof environmentId !== 'string' || !ID_RE.test(environmentId))) throw new BadRequest();
    const revoke = body['revoke'] === true;
    const row = this.owned(caller);
    if (row === null) return json({ error: 'unknown_install' }, 404);
    if (environmentId !== null && row.environment_id !== environmentId) return json({ ok: true, removed: false });
    if (revoke && row.access_ct !== null) {
      try {
        const access = await decryptToken(slack.keys, row.access_ct, aad(PROVIDER, row.workspace_id, 'access'));
        await uninstallSlackApp(slack.api, access.plaintext);
      } catch {
        // An unreadable token cannot remove the app; the install is deleted below either way.
      }
    }
    this.wipe();
    logFrame('slack-uninstall', row.environment_id, revoke ? 'revoked' : 'removed');
    return json({ ok: true, removed: true });
  }

  /**
   * A signed `app_uninstalled`, or `tokens_revoked` naming a bot token (D-10). An event from before
   * the install (`eventTimeMs + 999 < installed_at`) is a late retry from before a reinstall and
   * changes nothing. A failed account call answers 500 and keeps the row, so Slack's retry finishes.
   */
  private async revoked(body: Record<string, unknown>): Promise<Response> {
    const eventTimeMs = body['eventTimeMs'];
    if (typeof eventTimeMs !== 'number' || !Number.isSafeInteger(eventTimeMs) || eventTimeMs < 0) throw new BadRequest();
    const row = this.row();
    if (row === null) return json({ outcome: 'not_installed' });
    if (eventTimeMs + 999 < row.installed_at) {
      logFrame('slack-revoked', row.environment_id, 'stale');
      return json({ outcome: 'stale' });
    }
    try {
      await this.callAccount(row.account_do_id, INTERNAL.integrationRemoved, { provider: PROVIDER, workspaceId: row.workspace_id });
    } catch {
      logFrame('slack-revoked', row.environment_id, 'remove_failed');
      return json({ error: 'remove_failed' }, 500);
    }
    this.wipe();
    logFrame('slack-revoked', row.environment_id, 'deleted');
    return json({ outcome: 'deleted' });
  }

  /**
   * One verified Slack event (WI-6). The routes send the verified body; the event is read from it
   * here with the same contract reader the machine uses, so the actor authorized here is the actor
   * in the sealed body (D-2).
   */
  private async event(slack: Slack, request: Record<string, unknown>): Promise<Response> {
    const text = request['body'];
    if (typeof text !== 'string') throw new BadRequest();
    const event = readSlackEvent(parseJsonObject(text));
    if (event === null) throw new BadRequest();
    const threadKey = slackThreadKey(event.channel, event.rootTs);
    if (threadKey === null) throw new BadRequest();

    // Step 1: the install.
    const row = this.row();
    if (row === null || row.status !== 'active' || row.workspace_id !== event.teamId) return json({ outcome: 'not_installed' });

    // Step 2: a plain reply counts only in a thread Overdeck is working in (FR-9). Nothing is recorded.
    const now = this.deps.now();
    const bound = this.isBound(threadKey, now);
    if (event.source === 'thread' && !bound) return json({ outcome: 'not_bound' });

    // Step 3: dedupe by message (D-4).
    const key = event.eventId;
    if (this.seenBefore(key, now) || this.inFlight.has(key)) return json({ outcome: 'duplicate' });
    this.inFlight.add(key);
    try {
      // Step 4: authorize (FR-8, D-15). A plain thread message from someone not allowed is people
      // talking to each other: no answer, and no key, so a mention in the same message is still refused.
      if (!this.allowed(row, event.actorId)) {
        if (event.source === 'thread') return json({ outcome: 'ignored' });
        this.recordSeen(key, now);
        this.post(slack, row, refusalOf(event, row.installer_id));
        logFrame('slack-event', row.environment_id, 'refused');
        return json({ outcome: 'refused' });
      }

      // Step 5: forward to the account DO, which seals it to the target machine.
      const starts = (event.source === 'mention' || (event.source === 'dm' && event.threadTs === null)) && !bound;
      const envelope: DelegationEnvelopeV2 = {
        v: 2,
        eventId: crypto.randomUUID(),
        provider: PROVIDER,
        installationId: row.workspace_id,
        receivedAt: now,
        actorId: event.actorId,
        body: text,
      };
      let res: Response;
      try {
        res = await this.callAccountRaw(row.account_do_id, INTERNAL.integrationEvent, {
          provider: PROVIDER,
          workspaceId: row.workspace_id,
          environmentId: row.environment_id,
          sessionId: threadKey,
          kind: starts ? 'created' : 'prompted',
          plaintextB64: bytesToBase64(new TextEncoder().encode(JSON.stringify(envelope))),
        });
      } catch {
        logFrame('slack-event', row.environment_id, 'forward_failed');
        return json({ error: 'forward_failed' }, 500);
      }
      const answer = await readAnswer(res);
      const label = escapeSlack(typeof answer['label'] === 'string' && answer['label'] !== '' ? answer['label'] : FALLBACK_LABEL);
      const status = (text: string): SlackPost => ({ kind: 'message', channel: event.channel, threadTs: event.rootTs, text });

      // Step 6: the account DO's refusals; anything unexpected is retried by Slack.
      if (res.status === 404) {
        this.recordSeen(key, now);
        this.post(slack, row, status(SLACK_STATUS_TEXT.unknownMachine));
        logFrame('slack-event', row.environment_id, 'no_machine');
        return json({ outcome: 'no_machine' });
      }
      if (res.status === 429) {
        this.recordSeen(key, now);
        this.post(slack, row, status(SLACK_STATUS_TEXT.full(label)));
        logFrame('slack-event', row.environment_id, 'full');
        return json({ outcome: 'full' });
      }
      if (res.status !== 200 || typeof answer['delivered'] !== 'boolean') {
        logFrame('slack-event', row.environment_id, 'forward_failed');
        return json({ error: 'forward_failed' }, 500);
      }

      // Step 7: forwarded. Bind the thread, then the status line follows the answer.
      const delivered = answer['delivered'];
      this.recordSeen(key, now);
      // A DM needs no binding: its replies are read as direct messages, not thread replies.
      if ((starts || bound) && event.source !== 'dm') this.bind(threadKey, now);
      if (starts) this.post(slack, row, status(delivered ? SLACK_STATUS_TEXT.starting(label) : SLACK_STATUS_TEXT.queuedStart(label)));
      else if (!delivered) this.post(slack, row, status(SLACK_STATUS_TEXT.queuedReply(label)));
      const outcome = delivered ? 'forwarded' : 'held';
      logFrame('slack-event', row.environment_id, outcome);
      return json({ outcome });
    } finally {
      this.inFlight.delete(key);
    }
  }

  /** D-6140-9: a held start expired, so tell the thread its key names that nothing ran. */
  private expired(slack: Slack, body: Record<string, unknown>): Response {
    const thread = parseSlackThreadKey(field(body, 'sessionId', ID_RE));
    if (thread === null) throw new BadRequest();
    const label = escapeSlack(name(body['label']));
    const row = this.row();
    if (row === null || row.status !== 'active') return json({ outcome: 'not_installed' });
    this.post(slack, row, { kind: 'message', channel: thread.channel, threadTs: thread.ts, text: SLACK_STATUS_TEXT.expired(label) });
    return json({ outcome: 'posted' });
  }

  /** Whether Overdeck works in this thread: bound within the last 30 days (D-18). */
  private isBound(threadKey: string, now: number): boolean {
    return this.ctx.storage.sql
      .exec<{ key: string }>('SELECT key FROM slack_threads WHERE key = ? AND at > ?', threadKey, now - SLACK_THREAD_TTL_MS)
      .toArray().length > 0;
  }

  /** Binds a thread, or refreshes its time; drops expired bindings and keeps the newest 5,000 (D-18). */
  private bind(threadKey: string, now: number): void {
    const sql = this.ctx.storage.sql;
    sql.exec('INSERT OR REPLACE INTO slack_threads (key, at) VALUES (?, ?)', threadKey, now);
    sql.exec('DELETE FROM slack_threads WHERE at <= ?', now - SLACK_THREAD_TTL_MS);
    sql.exec('DELETE FROM slack_threads WHERE key NOT IN (SELECT key FROM slack_threads ORDER BY at DESC, key DESC LIMIT ?)', SLACK_THREADS_MAX);
  }

  /** Posts once after the answer (NFR-3); a failure is logged as an outcome code and never retried. */
  private post(slack: Slack, row: InstallRow, message: SlackPost): void {
    this.ctx.waitUntil(this.send(slack, row, message));
  }

  private async send(slack: Slack, row: InstallRow, message: SlackPost): Promise<void> {
    try {
      const token = await this.currentToken(slack, false);
      if (!token.ok) {
        logFrame('slack-post', row.environment_id, `failed_${token.error}`);
        return;
      }
      if (message.kind === 'ephemeral') {
        await postSlackEphemeral(slack.api, token.accessToken, { channel: message.channel, user: message.user, threadTs: message.threadTs, text: message.text });
      } else {
        await postSlackMessage(slack.api, token.accessToken, { channel: message.channel, threadTs: message.threadTs, text: message.text });
      }
      logFrame('slack-post', row.environment_id, 'posted');
    } catch (err) {
      if (err instanceof SlackApiError && isDeadToken(err.code)) {
        // Only the install that posted is marked: a reinstall since then keeps its new token.
        await this.markReconnect(row);
        logFrame('slack-post', row.environment_id, 'failed_dead_token');
        return;
      }
      logFrame('slack-post', row.environment_id, err instanceof SlackApiError ? 'failed_api' : err instanceof SlackUnavailable ? 'failed_unavailable' : 'failed');
    }
  }

  private async reEncryptAccess(slack: Slack, row: InstallRow, plaintext: string): Promise<void> {
    const ct = await encryptToken(slack.keys, plaintext, aad(PROVIDER, row.workspace_id, 'access'), this.deps.randomBytes);
    this.ctx.storage.sql.exec('UPDATE install SET access_ct = ? WHERE id = 1 AND access_ct = ?', ct, row.access_ct);
  }

  private slack(): Slack | null {
    const config = parseSlackConfig(this.env);
    if (config === null) return null;
    const keys = parseTokenKeys(config.tokenKeysRaw);
    return keys === null ? null : { config, keys, api: { fetch: this.deps.fetch, config } };
  }
}

/**
 * D-15: the refusal only the refused person sees. In a channel it is ephemeral, inside the thread
 * only when the event already was in one (an ephemeral reply would not show in a new thread). In a
 * direct message (`D…`) it is a normal message.
 */
function refusalOf(event: SlackInbound, installerId: string): SlackPost {
  const text = SLACK_STATUS_TEXT.refused(installerId);
  return event.channel.startsWith('D')
    ? { kind: 'message', channel: event.channel, threadTs: event.threadTs, text }
    : { kind: 'ephemeral', channel: event.channel, user: event.actorId, threadTs: event.threadTs, text };
}
