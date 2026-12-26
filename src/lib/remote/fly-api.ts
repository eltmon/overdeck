/**
 * Fly Machines REST API Client
 *
 * Wraps the Fly Machines API (flaps) for machine lifecycle management.
 * Base URL: https://api.machines.dev/v1
 *
 * Auth comes from a `FlyTokenSource` (PAN-4748): an explicit token
 * (`remote.fly.api_token_env` or `FLY_API_TOKEN`) is sent as-is and never
 * refreshed; flyctl's stored login (`~/.fly/config.yml`) is re-read per
 * request and, after a 401/403, refreshed once through `flyctl auth token`.
 */

import { Effect } from 'effect';
import {
  flyctlTokenSource,
  readStoredFlyTokenSync,
  staticFlyTokenSource,
  type FlyTokenSource,
} from './fly-token.js';
import { recordFlyLifecycleAction, type ComputeGuest, type FlyLifecycleAction } from '../costs/compute-events.js';
import { networkFetch } from '../network/outbound.js';

export interface FlyMachineConfig {
  image: string;
  env?: Record<string, string>;
  size?: string;          // e.g. "shared-cpu-2x"
  memory?: number;        // MB
  region?: string;        // e.g. "iad"
  auto_destroy?: boolean;
  restart?: { policy: 'no' | 'always' | 'on-failure'; max_retries?: number };
  metadata?: Record<string, string>;
  mounts?: FlyMount[];
  /** Fly proxy services (PAN-4652): e.g. 443 tls+http → internal 3011. */
  services?: Array<{ protocol: 'tcp'; internal_port: number; ports: Array<{ port: number; handlers: string[] }> }>;
}

export interface FlyMount {
  volume: string;
  path: string;
}

export interface FlyMachine {
  id: string;
  name: string;
  state: string;           // 'started', 'stopped', 'created', 'destroying', etc.
  region: string;
  image_ref?: { registry: string; repository: string; tag: string };
  instance_id?: string;
  private_ip?: string;
  created_at?: string;
  config?: {
    image: string;
    env?: Record<string, string>;
    guest?: { cpu_kind: string; cpus: number; memory_mb: number };
    mounts?: FlyMount[];
  };
}

export interface FlyExecResult {
  stdout: string;
  stderr: string;
  exit_code: number;
}

export interface FlyVolume {
  id: string;
  name: string;
  state: string; // 'created', 'pending', etc.
  size_gb: number;
  region: string;
  zone?: string;
  encrypted?: boolean;
  attached_machine_id?: string | null;
  attached_alloc_id?: string | null;
  created_at?: string;
  fstype?: string;
  snapshot_retention?: number;
  auto_backup_enabled?: boolean;
}

export interface FlyCreateVolumeInput {
  name: string;
  region: string;
  sizeGb: number;
  encrypted?: boolean;
}

export class FlyApiError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly body: string
  ) {
    super(message);
    this.name = 'FlyApiError';
  }
}

/** A 401 or 403 from the Machines API: the token was rejected (PAN-4748). */
export function isFlyAuthError(error: unknown): error is FlyApiError {
  return error instanceof FlyApiError && (error.statusCode === 401 || error.statusCode === 403);
}

/** The fix every surface prints for a rejected token. */
export const FLY_TOKEN_FIX =
  'run `fly auth login`, or set FLY_API_TOKEN (or the variable remote.fly.api_token_env names) to a long-lived token from `fly tokens create deploy -a <app>`';

export function flyTokenRejectedMessage(error: FlyApiError): string {
  return `Fly token rejected (${error.statusCode}): ${FLY_TOKEN_FIX}`;
}

const BASE_URL = 'https://api.machines.dev/v1';

function toComputeGuest(guest: { cpu_kind: string; cpus: number; memory_mb: number }): ComputeGuest {
  return { cpuKind: guest.cpu_kind, cpus: guest.cpus, memoryMb: guest.memory_mb };
}

export interface FlyApiClientOptions {
  /** Called after each successful create/start/stop/destroy (PAN-5841). Absent ⇒ nothing is recorded. */
  recordLifecycle?: (action: FlyLifecycleAction) => Promise<void> | void;
  now?: () => number;
}

export class FlyApiClient {
  private readonly tokens: FlyTokenSource;
  private readonly recordLifecycle: FlyApiClientOptions['recordLifecycle'] | null;
  private readonly now: () => number;

  constructor(token: string | FlyTokenSource, options: FlyApiClientOptions = {}) {
    this.tokens = typeof token === 'string' ? staticFlyTokenSource(token) : token;
    this.recordLifecycle = options.recordLifecycle ?? null;
    this.now = options.now ?? Date.now;
  }

  /** NFR-1: a recorder failure is logged, never thrown into the lifecycle call. */
  private async record(action: FlyLifecycleAction): Promise<void> {
    if (!this.recordLifecycle) return;
    try {
      await this.recordLifecycle(action);
    } catch (error) {
      console.warn(
        `[compute-events] could not record ${action.kind} of Fly machine ${action.machineId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private recordBare(kind: 'started' | 'stopped' | 'destroyed', appName: string, machineId: string): Promise<void> {
    return this.record({ kind, appName, machineId, machineName: null, region: null, guest: null, at: this.now() });
  }

  /** Where this client's token comes from (`pan doctor` reports it). */
  get tokenOrigin(): FlyTokenSource['origin'] {
    return this.tokens.origin;
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown
  ): Promise<T> {
    const url = `${BASE_URL}${path}`;
    const send = (token: string) =>
      networkFetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });

    const token = await this.tokens.current();
    let response = await send(token);
    if ((response.status === 401 || response.status === 403) && this.tokens.refresh) {
      const fresh = await this.tokens.refresh(token);
      if (fresh !== null && fresh !== token) response = await send(fresh);
    }

    const text = await response.text();

    if (!response.ok) {
      throw new FlyApiError(
        `Fly API error ${response.status} for ${method} ${path}: ${text}`,
        response.status,
        text
      );
    }

    if (!text) return undefined as T;

    try {
      return JSON.parse(text) as T;
    } catch {
      return text as unknown as T;
    }
  }

  /** Create a machine in an app */
  async createMachine(
    appName: string,
    name: string,
    config: FlyMachineConfig
  ): Promise<FlyMachine> {
    // Derive vCPU count from the size string ("shared-cpu-4x" → 4) — it was
    // hardcoded to 2, silently ignoring the configured vm_size.
    const cpus = config.size
      ? parseInt(config.size.match(/-(\d+)x$/)?.[1] ?? '2', 10)
      : 2;
    const requestedGuest = config.size
      ? { cpu_kind: 'shared', cpus, memory_mb: config.memory ?? 1024 }
      : undefined;
    const machine = await this.request<FlyMachine>('POST', `/apps/${appName}/machines`, {
      name,
      config: {
        image: config.image,
        env: config.env,
        services: config.services,
        guest: requestedGuest,
        restart: {
          policy: config.restart?.policy ?? 'no',
          ...(config.restart?.max_retries !== undefined
            ? { max_retries: config.restart.max_retries }
            : {}),
        },
        auto_destroy: config.auto_destroy,
        metadata: config.metadata,
        mounts: config.mounts,
      },
      region: config.region,
    });
    const guest = machine.config?.guest ?? requestedGuest;
    await this.record({
      kind: 'created',
      appName,
      machineId: machine.id,
      machineName: machine.name || name,
      region: machine.region || config.region || null,
      guest: guest ? toComputeGuest(guest) : null,
      at: this.now(),
    });
    return machine;
  }

  /** Destroy a machine (force=true for immediate) */
  async destroyMachine(appName: string, machineId: string): Promise<void> {
    await this.request<void>(
      'DELETE',
      `/apps/${appName}/machines/${machineId}?force=true`
    );
    await this.recordBare('destroyed', appName, machineId);
  }

  /** Start a stopped machine */
  async startMachine(appName: string, machineId: string): Promise<void> {
    await this.request<void>(
      'POST',
      `/apps/${appName}/machines/${machineId}/start`
    );
    await this.recordBare('started', appName, machineId);
  }

  /** Stop a running machine */
  async stopMachine(
    appName: string,
    machineId: string,
    signal?: string,
    timeout?: number
  ): Promise<void> {
    await this.request<void>(
      'POST',
      `/apps/${appName}/machines/${machineId}/stop`,
      signal || timeout ? { signal, timeout } : undefined
    );
    await this.recordBare('stopped', appName, machineId);
  }

  /** Get a machine by ID */
  async getMachine(appName: string, machineId: string): Promise<FlyMachine> {
    return this.request<FlyMachine>(
      'GET',
      `/apps/${appName}/machines/${machineId}`
    );
  }

  /** List all machines in an app */
  async listMachines(appName: string): Promise<FlyMachine[]> {
    const result = await this.request<FlyMachine[] | null>(
      'GET',
      `/apps/${appName}/machines`
    );
    return result ?? [];
  }

  /** Create a volume in an app */
  async createVolume(
    appName: string,
    input: FlyCreateVolumeInput
  ): Promise<FlyVolume> {
    const body: Record<string, unknown> = {
      name: input.name,
      region: input.region,
      size_gb: input.sizeGb,
    };
    if (input.encrypted !== undefined) {
      body.encrypted = input.encrypted;
    }
    return this.request<FlyVolume>('POST', `/apps/${appName}/volumes`, body);
  }

  /** Get a volume by ID */
  async getVolume(
    appName: string,
    volumeId: string
  ): Promise<FlyVolume> {
    return this.request<FlyVolume>(
      'GET',
      `/apps/${appName}/volumes/${volumeId}`
    );
  }

  /** List all volumes in an app */
  async listVolumes(appName: string): Promise<FlyVolume[]> {
    const result = await this.request<FlyVolume[] | null>(
      'GET',
      `/apps/${appName}/volumes`
    );
    return result ?? [];
  }

  /** Delete a volume by ID */
  async deleteVolume(appName: string, volumeId: string): Promise<void> {
    await this.request<void>(
      'DELETE',
      `/apps/${appName}/volumes/${volumeId}`
    );
  }

  /** Execute a command inside a running machine */
  async execCommand(
    appName: string,
    machineId: string,
    command: string[],
    timeout: number = 30
  ): Promise<FlyExecResult> {
    return this.request<FlyExecResult>(
      'POST',
      `/apps/${appName}/machines/${machineId}/exec`,
      { command, timeout }
    );
  }

  /** Wait for a machine to reach a target state */
  async waitForState(
    appName: string,
    machineId: string,
    state: string,
    timeout: number = 60
  ): Promise<void> {
    // Fly's /wait endpoint rejects timeout > 60s ("value must be inside range
    // [1s, 1m0s]"), so longer waits poll in 60s slices. A 408 from a slice
    // means that slice elapsed without reaching the state — keep polling
    // until our own deadline.
    const deadline = Date.now() + timeout * 1000;
    for (;;) {
      const remainingSec = Math.ceil((deadline - Date.now()) / 1000);
      if (remainingSec <= 0) {
        throw new FlyApiError(
          `Timed out after ${timeout}s waiting for machine ${machineId} to reach '${state}'`,
          408,
          ''
        );
      }
      const slice = Math.min(remainingSec, 60);
      try {
        await this.request<void>(
          'GET',
          `/apps/${appName}/machines/${machineId}/wait?state=${state}&timeout=${slice}`
        );
        return;
      } catch (err) {
        if (err instanceof FlyApiError && err.statusCode === 408) continue;
        throw err;
      }
    }
  }

  /** Create a Fly app if it doesn't exist */
  async ensureApp(appName: string, orgSlug: string): Promise<void> {
    try {
      await this.request<unknown>('GET', `/apps/${appName}`);
    } catch (err) {
      if (err instanceof FlyApiError && err.statusCode === 404) {
        await this.request<unknown>('POST', '/apps', {
          app_name: appName,
          org_slug: orgSlug,
          network: 'default',
        });
      } else {
        throw err;
      }
    }
  }
}

/** Create a FlyApiClient from an explicit token, env, or flyctl's stored auth */
export function createFlyApiClient(
  token?: string,
  options: FlyApiClientOptions = { recordLifecycle: recordFlyLifecycleAction },
): FlyApiClient {
  const explicit = token ?? process.env.FLY_API_TOKEN;
  if (explicit) {
    return new FlyApiClient(staticFlyTokenSource(explicit), options);
  }
  const stored = readStoredFlyTokenSync();
  if (stored) {
    return new FlyApiClient(flyctlTokenSource(stored), options);
  }
  throw new Error(
    'Fly API token not found. Run `fly auth login`, or set FLY_API_TOKEN.'
  );
}

// ─── Effect API ───────────────────────────────────────────────────────────────
// Additive Effect-typed wrappers around the FlyApiClient methods and the
// constructor helper, so callers in Effect graphs can stay end-to-end Effect
// without `Effect.tryPromise`-wrapping every call site. The wrappers surface
// HTTP failures as `FlyApiError` (already a tagged class) and missing-token
// failures as `ConfigError`.

const toFlyApiError = (cause: unknown): FlyApiError =>
  cause instanceof FlyApiError
    ? cause
    : new FlyApiError(
        cause instanceof Error ? cause.message : String(cause),
        0,
        '',
      );

/** Create a machine in an app (Effect variant). */
export const createMachine = (
  client: FlyApiClient,
  appName: string,
  name: string,
  config: FlyMachineConfig,
): Effect.Effect<FlyMachine, FlyApiError> =>
  Effect.tryPromise({
    try: () => client.createMachine(appName, name, config),
    catch: toFlyApiError,
  });

/** Destroy a machine (Effect variant). */
export const destroyMachine = (
  client: FlyApiClient,
  appName: string,
  machineId: string,
): Effect.Effect<void, FlyApiError> =>
  Effect.tryPromise({
    try: () => client.destroyMachine(appName, machineId),
    catch: toFlyApiError,
  });

/** Start a stopped machine (Effect variant). */
export const startMachine = (
  client: FlyApiClient,
  appName: string,
  machineId: string,
): Effect.Effect<void, FlyApiError> =>
  Effect.tryPromise({
    try: () => client.startMachine(appName, machineId),
    catch: toFlyApiError,
  });

/** Stop a running machine (Effect variant). */
export const stopMachine = (
  client: FlyApiClient,
  appName: string,
  machineId: string,
  signal?: string,
  timeout?: number,
): Effect.Effect<void, FlyApiError> =>
  Effect.tryPromise({
    try: () => client.stopMachine(appName, machineId, signal, timeout),
    catch: toFlyApiError,
  });

/** Get a machine by ID (Effect variant). */
export const getMachine = (
  client: FlyApiClient,
  appName: string,
  machineId: string,
): Effect.Effect<FlyMachine, FlyApiError> =>
  Effect.tryPromise({
    try: () => client.getMachine(appName, machineId),
    catch: toFlyApiError,
  });

/** List all machines in an app (Effect variant). */
export const listMachines = (
  client: FlyApiClient,
  appName: string,
): Effect.Effect<FlyMachine[], FlyApiError> =>
  Effect.tryPromise({
    try: () => client.listMachines(appName),
    catch: toFlyApiError,
  });

/** Create a volume in an app (Effect variant). */
export const createVolume = (
  client: FlyApiClient,
  appName: string,
  input: FlyCreateVolumeInput,
): Effect.Effect<FlyVolume, FlyApiError> =>
  Effect.tryPromise({
    try: () => client.createVolume(appName, input),
    catch: toFlyApiError,
  });

/** Get a volume by ID (Effect variant). */
export const getVolume = (
  client: FlyApiClient,
  appName: string,
  volumeId: string,
): Effect.Effect<FlyVolume, FlyApiError> =>
  Effect.tryPromise({
    try: () => client.getVolume(appName, volumeId),
    catch: toFlyApiError,
  });

/** List all volumes in an app (Effect variant). */
export const listVolumes = (
  client: FlyApiClient,
  appName: string,
): Effect.Effect<FlyVolume[], FlyApiError> =>
  Effect.tryPromise({
    try: () => client.listVolumes(appName),
    catch: toFlyApiError,
  });

/** Delete a volume by ID (Effect variant). */
export const deleteVolume = (
  client: FlyApiClient,
  appName: string,
  volumeId: string,
): Effect.Effect<void, FlyApiError> =>
  Effect.tryPromise({
    try: () => client.deleteVolume(appName, volumeId),
    catch: toFlyApiError,
  });

/** Execute a command inside a running machine (Effect variant). */
export const execCommand = (
  client: FlyApiClient,
  appName: string,
  machineId: string,
  command: string[],
  timeout?: number,
): Effect.Effect<FlyExecResult, FlyApiError> =>
  Effect.tryPromise({
    try: () => client.execCommand(appName, machineId, command, timeout),
    catch: toFlyApiError,
  });

/** Wait for a machine to reach a target state (Effect variant). */
export const waitForState = (
  client: FlyApiClient,
  appName: string,
  machineId: string,
  state: string,
  timeout?: number,
): Effect.Effect<void, FlyApiError> =>
  Effect.tryPromise({
    try: () => client.waitForState(appName, machineId, state, timeout),
    catch: toFlyApiError,
  });

/** Create a Fly app if it doesn't exist (Effect variant). */
export const ensureApp = (
  client: FlyApiClient,
  appName: string,
  orgSlug: string,
): Effect.Effect<void, FlyApiError> =>
  Effect.tryPromise({
    try: () => client.ensureApp(appName, orgSlug),
    catch: toFlyApiError,
  });
