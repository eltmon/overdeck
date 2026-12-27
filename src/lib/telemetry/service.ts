import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { PostHog, type PostHogOptions } from 'posthog-node';
import type { TelemetryEventName, TelemetryPropertiesFor } from '@overdeck/contracts';
import { describeDroppedConnection, isDroppedConnectionError, isOwnOutputError, trackSockets, watchPipes } from '../dropped-connection.js';
import { packageRoot } from '../paths.js';
import { resolveTelemetryEnabled } from './config.js';
import { getOrCreateInstallId } from './install-id.js';
import { getInstallKind } from './install-kind.js';
import { getOperatorHashIfEnabled } from './operator-hash.js';
import { createDetachedPostHogFetch } from './detached-fetch.js';
import { getCliTelemetryFlushForProcess, type AnalyticsClientType } from './process-mode.js';
import { networkFetch } from '../network/outbound.js';

const DEFAULT_POSTHOG_API_KEY = 'phc_pwvHeDutnCmAm8tZh5hRaQ7mMoho3T9gb4t4qRjK2Zjt';
const DEFAULT_POSTHOG_HOST = 'https://us.i.posthog.com';
const SHUTDOWN_TIMEOUT_MS = 2_000;
const FLAG_TIMEOUT_MS = 500;
/** PAN-7249: the net gives up when it catches more than this many dropped connections within the window. */
export const MAX_SURVIVED_ERRORS = 20;
const SURVIVED_ERRORS_WINDOW_MS = 1_000;

/** PAN-5100: the PostHog key and host this install sends to, shared with the phone's client config. */
export function resolvePostHogTarget(): { key: string; host: string } {
  return {
    key: process.env.POSTHOG_API_KEY ?? DEFAULT_POSTHOG_API_KEY,
    host: process.env.POSTHOG_HOST ?? DEFAULT_POSTHOG_HOST,
  };
}

export {
  getAnalyticsClientTypeForProcess,
  setAnalyticsClientTypeForProcess,
  type AnalyticsClientType,
} from './process-mode.js';

export interface AnalyticsServiceOptions {
  captureProcessExceptions?: boolean;
  fatalProcessExit?: (code: number) => never;
  featureFlagOverrides?: Readonly<Record<string, boolean>>;
}

export type TelemetryExceptionAction =
  | 'cli_command'
  | 'pipeline_transition'
  | 'server_boot'
  | 'uncaught_exception'
  | 'unhandled_rejection';

/** PAN-7249: what ended the process. `detail` is the stack, or the inspected value when it is not an Error. */
export interface FatalReport {
  readonly at: string;
  readonly cause: 'uncaught_exception' | 'unhandled_rejection';
  readonly version: string;
  readonly uptimeSeconds: number;
  readonly pid: number;
  readonly message: string;
  readonly detail: string;
  /** True when the process ends only because nothing reads its stdout or stderr any more: an end, not a crash. */
  readonly outputClosed: boolean;
}

export interface ProcessExceptionHooks {
  /** A dropped connection that nothing handled was caught and logged; the process goes on. */
  onDroppedConnection?: (error: NodeJS.ErrnoException) => void;
  /** The process is about to end. Runs before the report is written to stderr; it must be synchronous. */
  onFatal?: (report: FatalReport) => void;
}

export interface TelemetryExceptionContext {
  action: TelemetryExceptionAction;
}

let cachedOverdeckVersion: string | undefined;
const sharedAnalyticsServices = new Map<AnalyticsClientType, AnalyticsService>();
const pendingAnalyticsTasks = new Set<Promise<unknown>>();

function getOverdeckVersion(): string {
  if (cachedOverdeckVersion) return cachedOverdeckVersion;
  try {
    const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as { version?: unknown };
    cachedOverdeckVersion = typeof manifest.version === 'string' ? manifest.version : 'unknown';
  } catch {
    cachedOverdeckVersion = 'unknown';
  }
  return cachedOverdeckVersion;
}

export function telemetryBlockedForProcess(): boolean {
  return Boolean(process.env.VITEST) || process.env.NODE_ENV === 'test';
}

export class AnalyticsService {
  private client: PostHog | undefined;
  private processExceptionHandlers: {
    uncaughtException: (error: Error) => void;
    unhandledRejection: (reason: unknown) => void;
  } | undefined;
  private fatalExceptionInFlight = false;
  private reportingDroppedConnection = false;
  /** When the last survived errors came, newest last; see `MAX_SURVIVED_ERRORS`. */
  private readonly survivedAt: number[] = [];
  /** PAN-7249: set by `installProcessExceptionHandlers`; the handlers then outlive `shutdown()`. */
  private processOwner: ProcessExceptionHooks | undefined;

  constructor(
    private readonly clientType: AnalyticsClientType,
    private readonly options: AnalyticsServiceOptions = {},
  ) {}

  capture<Event extends TelemetryEventName>(
    event: Event,
    properties: TelemetryPropertiesFor<Event>,
  ): void {
    const client = this.getClient();
    if (!client) return;

    try {
      const operatorHash = getOperatorHashIfEnabled();
      client.capture({
        distinctId: getOrCreateInstallId(),
        event,
        properties: {
          ...properties,
          $process_person_profile: false,
          platform: process.platform,
          arch: process.arch,
          overdeckVersion: getOverdeckVersion(),
          clientType: this.clientType,
          install_kind: getInstallKind(),
          // PAN-4264: opt-in pseudonymous grouping of one operator's installs.
          ...(operatorHash ? { operatorHash } : {}),
        },
      });
    } catch {
      // Analytics must never fail the caller.
    }
  }

  captureException(_error: unknown, context: TelemetryExceptionContext): void {
    const client = this.getClient();
    if (!client) return;

    const sanitized = new Error(`Overdeck ${context.action} operation failed`);
    sanitized.name = 'OverdeckTelemetryException';
    sanitized.stack = undefined;

    try {
      const operatorHash = getOperatorHashIfEnabled();
      client.captureException(
        sanitized,
        getOrCreateInstallId(),
        {
          action: context.action,
          $process_person_profile: false,
          platform: process.platform,
          arch: process.arch,
          overdeckVersion: getOverdeckVersion(),
          clientType: this.clientType,
          install_kind: getInstallKind(),
          ...(operatorHash ? { operatorHash } : {}),
        },
      );
    } catch {
      // Analytics must never fail the caller.
    }
  }

  async isFeatureEnabled(flag: string, fallback: boolean): Promise<boolean> {
    const override = this.options.featureFlagOverrides?.[flag];
    if (typeof override === 'boolean') return override;

    const client = this.getClient();
    if (!client) return fallback;

    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        client.isFeatureEnabled(flag, getOrCreateInstallId(), {
          sendFeatureFlagEvents: false,
        }),
        new Promise<boolean>((resolve) => {
          timeout = setTimeout(() => resolve(fallback), FLAG_TIMEOUT_MS);
        }),
      ]);
      return typeof result === 'boolean' ? result : fallback;
    } catch {
      return fallback;
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  async shutdown(timeoutMs = SHUTDOWN_TIMEOUT_MS): Promise<void> {
    this.detachProcessExceptionHandlers();
    const client = this.client;
    if (!client) return;
    this.client = undefined;

    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const shutdown = Promise.resolve(client.shutdown(Math.max(0, timeoutMs)));
      if (timeoutMs <= 0) return;
      await Promise.race([
        shutdown,
        new Promise<void>((resolve) => { timeout = setTimeout(resolve, timeoutMs); }),
      ]);
    } catch {
      // Analytics must never fail shutdown.
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  /**
   * PAN-7249: attach the process exception handlers now and for good, whether or not telemetry is on.
   * A dropped connection that no listener handled is logged and reported to `onDroppedConnection`, and
   * the process goes on; every other error goes to `onFatal` and stderr and ends the process.
   */
  installProcessExceptionHandlers(hooks: ProcessExceptionHooks = {}): void {
    this.processOwner = hooks;
    trackSockets();
    this.attachProcessExceptionHandlers();
  }

  /** True when `error` is only a peer that went away: it is logged, never fatal. */
  private survivesDroppedConnection(error: unknown): boolean {
    if (!isDroppedConnectionError(error)) return false;
    // An error raised while reporting is never reported again, so a report cannot feed itself.
    if (this.reportingDroppedConnection) return true;
    // More than this in one second is a loop, not clients going away: end as for any other error.
    const now = Date.now();
    this.survivedAt.push(now);
    if (this.survivedAt.length > MAX_SURVIVED_ERRORS && now - this.survivedAt.shift()! < SURVIVED_ERRORS_WINDOW_MS) return false;
    this.reportingDroppedConnection = true;
    try {
      console.error(describeDroppedConnection(error));
      this.processOwner?.onDroppedConnection?.(error);
    } catch {
      // Reporting must not turn a survivable error into a fatal one.
    } finally {
      this.reportingDroppedConnection = false;
    }
    return true;
  }

  private attachProcessExceptionHandlers(): void {
    if (!this.options.captureProcessExceptions || this.processExceptionHandlers) return;
    watchPipes();
    const uncaughtException = (error: Error): void => {
      if (this.survivesDroppedConnection(error)) return;
      this.captureFatalProcessException(error, 'uncaught_exception');
    };
    const unhandledRejection = (reason: unknown): void => {
      if (this.survivesDroppedConnection(reason)) return;
      this.captureFatalProcessException(reason, 'unhandled_rejection');
    };
    this.processExceptionHandlers = { uncaughtException, unhandledRejection };
    process.on('uncaughtException', uncaughtException);
    process.on('unhandledRejection', unhandledRejection);
  }

  private captureFatalProcessException(
    error: unknown,
    action: Extract<TelemetryExceptionAction, 'uncaught_exception' | 'unhandled_rejection'>,
  ): void {
    if (this.fatalExceptionInFlight) return;
    this.fatalExceptionInFlight = true;
    process.exitCode = 1;
    try {
      const report: FatalReport = {
        at: new Date().toISOString(),
        cause: action,
        version: getOverdeckVersion(),
        uptimeSeconds: Math.round(process.uptime()),
        pid: process.pid,
        message: error instanceof Error ? `${error.name}: ${error.message}` : inspect(error),
        detail: error instanceof Error
          ? error.stack ?? `${error.name}: ${error.message}`
          : inspect(error),
        outputClosed: isOwnOutputError(error),
      };
      try {
        this.processOwner?.onFatal?.(report);
      } catch {
        // The report below must be written whatever the hook does.
      }
      process.stderr.write(`[crash] ${report.at} ${action} ended Overdeck ${report.version} (pid ${report.pid}, up ${report.uptimeSeconds} s):\n${report.detail}\n`);
    } catch {
      // Local logging failure must not prevent the bounded fatal flush and exit.
    }
    try {
      this.captureException(error, { action });
    } catch {
      // Nothing here may throw: Node would end the process with its own code 7 and no report.
    }
    void this.shutdown().finally(() => {
      const exit = this.options.fatalProcessExit ?? process.exit;
      exit(1);
    });
  }

  private detachProcessExceptionHandlers(): void {
    const handlers = this.processExceptionHandlers;
    if (!handlers || this.processOwner) return;
    process.off('uncaughtException', handlers.uncaughtException);
    process.off('unhandledRejection', handlers.unhandledRejection);
    this.processExceptionHandlers = undefined;
  }

  private getClient(): PostHog | undefined {
    if (!isTelemetryOn()) {
      void this.shutdown();
      return undefined;
    }
    if (this.client) return this.client;

    try {
      const target = resolvePostHogTarget();
      // PAN-6443: the production CLI hands exit-time capture batches to a detached child.
      const detached = this.clientType === 'cli' && getCliTelemetryFlushForProcess() === 'detached';
      this.client = new PostHog(
        target.key,
        {
          host: target.host,
          enableExceptionAutocapture: false,
          ...(detached ? { fetch: createDetachedPostHogFetch(), disableCompression: true } : {}),
          // PAN-7396: a refused batch stays in PostHog's queue, like any network error.
          ...(this.clientType === 'server' ? { fetch: telemetryFetch } : {}),
        },
      );
      this.attachProcessExceptionHandlers();
      return this.client;
    } catch {
      return undefined;
    }
  }
}

const telemetryFetch: NonNullable<PostHogOptions['fetch']> = (url, options) =>
  networkFetch(url, options as RequestInit, { lane: 'background', write: false }) as ReturnType<NonNullable<PostHogOptions['fetch']>>;

/** Whether an event would be sent now. A configuration that cannot be read means no. */
export function isTelemetryOn(): boolean {
  try {
    return !telemetryBlockedForProcess() && resolveTelemetryEnabled();
  } catch {
    return false;
  }
}

export function getAnalyticsService(clientType: AnalyticsClientType): AnalyticsService {
  const existing = sharedAnalyticsServices.get(clientType);
  if (existing) return existing;

  const analytics = new AnalyticsService(clientType, {
    captureProcessExceptions: clientType === 'server',
  });
  sharedAnalyticsServices.set(clientType, analytics);
  return analytics;
}

export function trackAnalyticsTask<Task extends Promise<unknown>>(task: Task): Task {
  pendingAnalyticsTasks.add(task);
  const remove = (): void => { pendingAnalyticsTasks.delete(task); };
  void task.then(remove, remove);
  return task;
}

async function waitForPendingAnalyticsTasks(timeoutMs: number): Promise<void> {
  if (pendingAnalyticsTasks.size === 0 || timeoutMs <= 0) return;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled([...pendingAnalyticsTasks]),
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

export async function shutdownAnalyticsServices(): Promise<void> {
  const deadline = Date.now() + SHUTDOWN_TIMEOUT_MS;
  await waitForPendingAnalyticsTasks(SHUTDOWN_TIMEOUT_MS);
  const remainingMs = Math.max(0, deadline - Date.now());
  await Promise.all(
    [...sharedAnalyticsServices.values()].map((analytics) =>
      analytics.shutdown(remainingMs)),
  );
}

export async function synchronizeAnalyticsServices(): Promise<void> {
  let enabled = false;
  try {
    enabled = resolveTelemetryEnabled();
  } catch {
    // A configuration read failure must fail closed.
  }
  if (enabled) return;
  await shutdownAnalyticsServices();
}
