/**
 * The Jira host of the IntegrationInstall Durable Object (PRD PAN-6924 WI-3, D-6, D-7, D-11). Web APIs
 * only; index.ts wraps it in the `cloudflare:workers` class and picks it with `installHostFor`.
 *
 * One instance per grant, keyed `INSTALLS.idFromName("jira:" + workspaceId)`, where `workspaceId` is
 * `jiraWorkspaceId` (jira-routes.ts): one person, on one target machine of one overdeck.ai account, at
 * one Jira site. An existing key therefore never changes owner, machine, person or site, and an
 * install that would change one is refused. Jira differs from the other hosts in three ways:
 *
 * - `/install` writes both tokens as AES-256-GCM ciphertext bound to `jira:<workspaceId>:<kind>`, with
 *   expiry, metadata and revision in one transaction, then publishes the index row. If the account DO
 *   refuses (for instance because the machine left, D-7), the previous grant comes back, or a
 *   first-time grant is wiped. Installs and uninstalls run one at a time, so neither can interleave
 *   with that.
 * - `/status` and `/uninstall` need no Jira secrets (D-6): disconnecting never depends on Atlassian.
 *   Atlassian offers no revoke call, so `/uninstall` only deletes Overdeck's copy.
 * - There are no events and no allowlist: those paths answer 404.
 *
 * The shared row holds the site in `workspace_name`, the Atlassian account id in `app_user_id` and its
 * SHA-256 in `installer_id`. `jira_meta` holds the cloudId and a revision that only ever grows, also
 * across an uninstall, so a late answer about an old grant can be told from the current one.
 * Logs carry outcome codes only.
 */
import type { IntegrationInstallView } from '../../../../packages/contracts/src/connect.ts';
import type { Deps, Env } from '../env.ts';
import { HDR_ACCOUNT_DO, INSTALL_PATHS, INTERNAL, parseJiraConfig } from '../env.ts';
import { json } from '../http.ts';
import { sha256Hex } from '../inbox.ts';
import { logFrame } from '../log.ts';
import type { InstallRow } from './install-base.ts';
import { aad, ACCOUNT_DO_ID_RE, BadRequest, field, ID_RE, InstallHostBase, name, readBody } from './install-base.ts';
import type { JiraApiContext } from './jira-api.ts';
import { canonicalJiraOrigin, JIRA_ACCOUNT_ID_RE, JIRA_CLOUD_ID_RE, JIRA_TOKEN_RE } from './jira-api.ts';
import type { TokenKeySet } from './token-crypto.ts';
import { encryptToken, parseTokenKeys } from './token-crypto.ts';

const PROVIDER = 'jira';
const WORKSPACE_ID_RE = /^[0-9a-f]{64}$/;

export const JIRA_META_SCHEMA =
  'CREATE TABLE IF NOT EXISTS jira_meta (id INTEGER PRIMARY KEY CHECK (id = 1), cloud_id TEXT, revision INTEGER NOT NULL)';

interface Jira {
  readonly keys: TokenKeySet;
  readonly api: JiraApiContext;
}

interface JiraMeta {
  readonly cloudId: string | null;
  readonly revision: number;
}

export class JiraInstallHost extends InstallHostBase {
  protected readonly provider = PROVIDER;
  /** The tail of the install and uninstall queue; it never rejects. */
  private changes: Promise<unknown> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env, deps: Deps) {
    super(ctx, env, deps);
    ctx.storage.sql.exec(JIRA_META_SCHEMA);
  }

  async fetch(req: Request): Promise<Response> {
    const { pathname } = new URL(req.url);
    if (req.method !== 'POST') return json({ error: 'not_found' }, 404);
    const caller = req.headers.get(HDR_ACCOUNT_DO);
    try {
      switch (pathname) {
        case INSTALL_PATHS.install: return await this.install(await readBody(req));
        case INSTALL_PATHS.status: return this.status(caller);
        case INSTALL_PATHS.uninstall: {
          const body = await readBody(req);
          return await this.exclusive(async () => this.uninstall(caller, body));
        }
        default: return json({ error: 'not_found' }, 404);
      }
    } catch (err) {
      if (err instanceof BadRequest) return json({ error: 'bad_request' }, 400);
      logFrame(`jira-install${pathname}`, null, 'internal_error');
      return json({ error: 'internal_error' }, 500);
    }
  }

  protected override view(row: InstallRow): IntegrationInstallView {
    const { cloudId } = this.meta();
    return { ...super.view(row), ...(cloudId === null ? {} : { jira: { site: row.workspace_name, cloudId } }) };
  }

  /** Deletes the grant and everything about it except the revision, which moves on. */
  protected override wipe(): void {
    this.ctx.storage.transactionSync(() => {
      super.wipe();
      this.writeMeta(null);
    });
  }

  /** Runs `change` after every earlier install and uninstall has finished. */
  private exclusive<T>(change: () => Promise<T>): Promise<T> {
    const result = this.changes.then(change);
    this.changes = result.catch(() => undefined);
    return result;
  }

  private async install(body: Record<string, unknown>): Promise<Response> {
    const jira = this.jira();
    if (jira === null) return json({ error: 'integration_not_configured' }, 503);
    const accountId = field(body, 'accountId', JIRA_ACCOUNT_ID_RE);
    const accountDoId = field(body, 'accountDoId', ACCOUNT_DO_ID_RE);
    const environmentId = field(body, 'environmentId', ID_RE);
    const workspaceId = field(body, 'workspaceId', WORKSPACE_ID_RE);
    const cloudId = field(body, 'cloudId', JIRA_CLOUD_ID_RE);
    const site = canonicalJiraOrigin(body['site']);
    if (site === null || site !== body['site']) throw new BadRequest();
    const displayName = name(body['displayName']);
    const accessToken = field(body, 'accessToken', JIRA_TOKEN_RE);
    const refreshToken = field(body, 'refreshToken', JIRA_TOKEN_RE);
    const expiresIn = body['expiresIn'];
    if (typeof expiresIn !== 'number' || !Number.isFinite(expiresIn) || expiresIn <= 0) throw new BadRequest();

    const now = this.deps.now();
    const next: InstallRow = {
      provider: PROVIDER, workspace_id: workspaceId, workspace_name: site,
      account_do_id: accountDoId, environment_id: environmentId,
      app_user_id: accountId, installer_id: await sha256Hex(accountId), installer_name: displayName,
      status: 'active',
      access_ct: await encryptToken(jira.keys, accessToken, aad(PROVIDER, workspaceId, 'access'), this.deps.randomBytes),
      access_expires_at: Math.floor(now + expiresIn * 1000),
      refresh_ct: await encryptToken(jira.keys, refreshToken, aad(PROVIDER, workspaceId, 'refresh'), this.deps.randomBytes),
      installed_at: now, updated_at: now,
    };
    return this.exclusive(() => this.replace(next, cloudId));
  }

  /** Stores the grant, publishes it to the account, and undoes the store when publishing fails. */
  private async replace(next: InstallRow, cloudId: string): Promise<Response> {
    const previous = this.row();
    const previousCloudId = this.meta().cloudId;
    if (previous !== null && !sameGrant(previous, previousCloudId, next, cloudId)) {
      logFrame('jira-install', next.environment_id, 'conflict');
      return json({ error: 'conflict' }, 409);
    }
    this.store(next, cloudId);
    try {
      await this.callAccount(next.account_do_id, INTERNAL.integrationInstalled, {
        provider: PROVIDER, workspaceId: next.workspace_id, workspaceName: next.workspace_name,
        environmentId: next.environment_id, installedAt: next.installed_at,
      });
    } catch {
      if (previous === null) this.wipe();
      else this.store(previous, previousCloudId);
      logFrame('jira-install', next.environment_id, previous === null ? 'publish_failed_wiped' : 'publish_failed_restored');
      return json({ error: 'publish_failed' }, 502);
    }
    logFrame('jira-install', next.environment_id, previous === null ? 'installed' : 'reinstalled');
    return json({ ok: true });
  }

  /** Writes the whole grant and the next revision together. */
  private store(row: InstallRow, cloudId: string | null): void {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO install (id, provider, workspace_id, workspace_name, account_do_id, environment_id, app_user_id,
           installer_id, installer_name, status, access_ct, access_expires_at, refresh_ct, installed_at, updated_at)
         VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        row.provider, row.workspace_id, row.workspace_name, row.account_do_id, row.environment_id, row.app_user_id,
        row.installer_id, row.installer_name, row.status, row.access_ct, row.access_expires_at, row.refresh_ct,
        row.installed_at, row.updated_at,
      );
      this.writeMeta(cloudId);
    });
  }

  /** `environmentId` null is the account's own teardown; a machine id must be the target's. */
  private uninstall(caller: string | null, body: Record<string, unknown>): Response {
    const environmentId = body['environmentId'];
    if (environmentId !== null && (typeof environmentId !== 'string' || !ID_RE.test(environmentId))) throw new BadRequest();
    const row = this.owned(caller);
    if (row === null) return json({ error: 'unknown_install' }, 404);
    if (environmentId !== null && row.environment_id !== environmentId) return json({ ok: true, removed: false });
    this.wipe();
    logFrame('jira-uninstall', row.environment_id, 'removed');
    return json({ ok: true, removed: true });
  }

  private meta(): JiraMeta {
    const row = this.ctx.storage.sql
      .exec<{ cloud_id: string | null; revision: number }>('SELECT cloud_id, revision FROM jira_meta WHERE id = 1')
      .toArray()[0];
    return row === undefined ? { cloudId: null, revision: 0 } : { cloudId: row.cloud_id, revision: row.revision };
  }

  /** Sets the cloudId and moves the revision on; call it inside the transaction it belongs to. */
  private writeMeta(cloudId: string | null): void {
    this.ctx.storage.sql.exec('INSERT OR REPLACE INTO jira_meta (id, cloud_id, revision) VALUES (1, ?, ?)', cloudId, this.meta().revision + 1);
  }

  private jira(): Jira | null {
    const config = parseJiraConfig(this.env);
    if (config === null) return null;
    const keys = parseTokenKeys(config.tokenKeysRaw);
    return keys === null ? null : { keys, api: { fetch: this.deps.fetch, config } };
  }
}

/** The four parts of the key; the key is their hash, so a difference means a wrong or forged call. */
function sameGrant(previous: InstallRow, previousCloudId: string | null, next: InstallRow, cloudId: string): boolean {
  return previous.workspace_id === next.workspace_id
    && previous.account_do_id === next.account_do_id
    && previous.environment_id === next.environment_id
    && previous.app_user_id === next.app_user_id
    && previousCloudId === cloudId;
}
