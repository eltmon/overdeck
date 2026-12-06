/**
 * Worker entry for the connect service: the ONLY module that imports `cloudflare:workers`.
 * HTTP goes to routes.handle(); each account's Durable Object delegates to DirectoryHost (directory.ts).
 * PAN-6140: IntegrationInstall is the per-provider-workspace Durable Object of the integration intake.
 */
import { DurableObject } from 'cloudflare:workers';
import { DirectoryHost } from './directory.ts';
import type { Env } from './env.ts';
import { productionDeps } from './env.ts';
import { IntegrationInstallHost } from './integrations/install.ts';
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
 * PAN-6140: one instance per provider workspace, keyed `env.INSTALLS.idFromName("linear:" + organizationId)`;
 * it delegates to IntegrationInstallHost (integrations/install.ts).
 */
export class IntegrationInstall extends DurableObject<Env> {
  private readonly host: IntegrationInstallHost;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.host = new IntegrationInstallHost(ctx, env, productionDeps);
  }

  override fetch(req: Request): Promise<Response> {
    return this.host.fetch(req);
  }
}

export default {
  fetch(req, env) {
    return handle(req, env, productionDeps);
  },
} satisfies ExportedHandler<Env>;
