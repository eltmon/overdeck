/**
 * Worker entry for the connect service: the ONLY module that imports `cloudflare:workers`.
 * HTTP goes to routes.handle(); each account's Durable Object delegates to DirectoryHost (directory.ts).
 * PAN-6140: IntegrationInstall is the per-provider-workspace Durable Object of the integration intake.
 * PAN-6141, PAN-6924, PAN-7672: it serves Slack, Jira and Google Chat too, picking the host from the `X-Connect-Provider` header.
 */
import { DurableObject } from 'cloudflare:workers';
import { DirectoryHost } from './directory.ts';
import type { Env } from './env.ts';
import { HDR_PROVIDER, productionDeps } from './env.ts';
import { GOOGLE_CHAT_ROUTE, GoogleChatInstallHost, GoogleChatRouteHost } from './integrations/google-chat-install.ts';
import { GOOGLE_CHAT_SHARED_FILE, GoogleChatSharedFileHost } from './integrations/google-chat-shared-file.ts';
import { installAlarm } from './integrations/install-alarm.ts';
import { IntegrationInstallHost } from './integrations/install.ts';
import { JiraInstallHost } from './integrations/jira-install.ts';
import { installHostFor, SlackInstallHost } from './integrations/slack-install.ts';
import { handle } from './routes.ts';

/** One instance per account, keyed by the account user id (`env.DIRECTORY.idFromName(userId)`). */
export class AccountDirectory extends DurableObject<Env> {
  private readonly host: DirectoryHost;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.host = new DirectoryHost(ctx, env, productionDeps);
  }

  override fetch(req: Request): Promise<Response> {
    return this.host.fetch(req);
  }

  override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    return this.host.webSocketMessage(ws, message);
  }

  override webSocketClose(ws: WebSocket): Promise<void> {
    return this.host.webSocketClose(ws);
  }

  override webSocketError(ws: WebSocket): Promise<void> {
    return this.host.webSocketError(ws);
  }

  override alarm(): Promise<void> {
    return this.host.alarm();
  }
}

/**
 * PAN-6140: one instance per provider workspace, keyed `env.INSTALLS.idFromName("<provider>:" + workspaceId)`.
 * It delegates to IntegrationInstallHost (integrations/install.ts), or, for a request whose
 * `X-Connect-Provider` is `slack` or `jira`, to SlackInstallHost (integrations/slack-install.ts, PAN-6141)
 * or JiraInstallHost (integrations/jira-install.ts, PAN-6924). Both are created on first use, so
 * Linear's objects never get their tables. A Jira object is one person's grant, not a workspace.
 * Google Chat has two kinds of object (integrations/google-chat-install.ts, PAN-7672): one person's
 * connection (`google-chat`) and a route to one (`google-chat-route`). A file sent to a space is a third
 * kind (`google-chat-shared-file`, PAN-8329) with a made-up id instead of a name. The alarm ends a shared file. In the
 * others it deletes the expired ids of handled events and bound threads (PAN-7696), and a connection that nobody signed
 * in to again within 30 days after its token was refused (PAN-7697).
 */
export class IntegrationInstall extends DurableObject<Env> {
  private readonly linear: IntegrationInstallHost;
  private slackHost: SlackInstallHost | null = null;
  private jiraHost: JiraInstallHost | null = null;
  private googleChatHost: GoogleChatInstallHost | null = null;
  private googleChatRouteHost: GoogleChatRouteHost | null = null;
  private sharedFileHost: GoogleChatSharedFileHost | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.linear = new IntegrationInstallHost(ctx, env, productionDeps);
  }

  override fetch(req: Request): Promise<Response> {
    const provider = req.headers.get(HDR_PROVIDER);
    if (provider === 'google-chat') return (this.googleChatHost ??= new GoogleChatInstallHost(this.ctx, this.env, productionDeps)).fetch(req);
    if (provider === GOOGLE_CHAT_ROUTE) return (this.googleChatRouteHost ??= new GoogleChatRouteHost(this.ctx)).fetch(req);
    if (provider === GOOGLE_CHAT_SHARED_FILE) return (this.sharedFileHost ??= new GoogleChatSharedFileHost(this.ctx, productionDeps)).fetch(req);
    return this.hostOf(provider).fetch(req);
  }

  override alarm(): Promise<void> {
    return installAlarm(this.ctx, productionDeps, (provider) => this.hostOf(provider));
  }

  /** One instance of each host for requests and the alarm, because the queue of installs lives in it. */
  private hostOf(provider: string | null): IntegrationInstallHost | SlackInstallHost | JiraInstallHost {
    return installHostFor(
      provider,
      this.linear,
      () => (this.slackHost ??= new SlackInstallHost(this.ctx, this.env, productionDeps)),
      () => (this.jiraHost ??= new JiraInstallHost(this.ctx, this.env, productionDeps)),
    );
  }
}

export default {
  fetch(req, env) {
    return handle(req, env, productionDeps);
  },
} satisfies ExportedHandler<Env>;
