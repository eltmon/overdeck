/**
 * Worker entry for the connect service: the ONLY module that imports `cloudflare:workers`.
 * HTTP goes to routes.handle(); each account's Durable Object delegates to DirectoryHost (directory.ts).
 * PAN-6140: IntegrationInstall is the per-provider-workspace Durable Object of the integration intake.
 * PAN-6141, PAN-6924: it serves Slack and Jira too, picking the host from the `X-Connect-Provider` header.
 */
import { DurableObject } from 'cloudflare:workers';
import { DirectoryHost } from './directory.ts';
import type { Env } from './env.ts';
import { productionDeps } from './env.ts';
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
 */
export class IntegrationInstall extends DurableObject<Env> {
  private readonly linear: IntegrationInstallHost;
  private slackHost: SlackInstallHost | null = null;
  private jiraHost: JiraInstallHost | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.linear = new IntegrationInstallHost(ctx, env, productionDeps);
  }

  override fetch(req: Request): Promise<Response> {
    return installHostFor(
      req,
      this.linear,
      () => (this.slackHost ??= new SlackInstallHost(this.ctx, this.env, productionDeps)),
      () => (this.jiraHost ??= new JiraInstallHost(this.ctx, this.env, productionDeps)),
    ).fetch(req);
  }
}

export default {
  fetch(req, env) {
    return handle(req, env, productionDeps);
  },
} satisfies ExportedHandler<Env>;
