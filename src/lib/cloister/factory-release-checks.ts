/**
 * PAN-6518: release check configuration and the read-only HTTP release checks.
 *
 * Role: {@link resolveReleaseVerificationConfig} reads the opt-in
 * `verification.release` block of a project (projects.yaml) and validates
 * every environment and check. {@link runReleaseChecks} runs the checks of one
 * environment against one deployed revision, and {@link classifyReleaseCheck}
 * maps one probe to `pass`, `fail` or `unknown`.
 *
 * Read-only probe rule (NFR-4): a check probes only the URL that projects.yaml
 * names, only with `GET` or `HEAD`, with no cookies, credentials, custom
 * headers or request body, and never follows a redirect (`redirect: 'manual'`,
 * so a 3xx answer is classified against `expect_status`). A URL from a webhook,
 * a deployment or a status is never probed.
 *
 * Deadline rule (NFR-3): every check has a deadline (`timeout_seconds`, default
 * 10, clamped to 1–60) built from an `AbortController` and the injected
 * `setTimeout`, never `AbortSignal.timeout` (it ignores fake timers). The
 * deadline is raced against the request and the body read, so a server that
 * never answers still ends the check. One check run spends at most
 * {@link RELEASE_CHECK_RUN_BUDGET_MS} on checks, counted after the settle wait;
 * once it is spent, every remaining check is `unknown`/`budget-exhausted` with
 * no request. Response text is untrusted: it is redacted and cut before it is
 * stored, and it is never interpreted.
 */

import { requiresMergeSet } from '../merge-set.js';
import type { ProjectConfig } from '../projects.js';
import { redactSensitiveText } from '../secret-redaction.js';

export const RELEASE_CHECK_RUN_BUDGET_MS = 5 * 60_000;

const MAX_ENVIRONMENTS = 10;
const MAX_CHECKS = 10;
const DEFAULT_TIMEOUT_SECONDS = 10;
const MIN_TIMEOUT_SECONDS = 1;
const MAX_TIMEOUT_SECONDS = 60;
const MAX_SETTLE_SECONDS = 600;
const MAX_EXPECT_BODY_CHARS = 200;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_BODY_EXCERPT_CHARS = 2_000;
const MAX_REVISION_CHARS = 64;
const CHECK_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const HEADER_NAME_PATTERN = /^[A-Za-z0-9-]{1,64}$/;
const REVISION_PATTERN = /^[0-9a-f]{7,40}$/;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export interface ReleaseCheckConfig {
  id: string;
  url: string;
  method: 'GET' | 'HEAD';
  expectStatus: number;
  expectBody: string | null;
  revisionHeader: string | null;
  timeoutMs: number;
}

export interface ReleaseEnvironmentConfig {
  name: string;
  recoveryUrl: string | null;
  settleMs: number;
  checks: ReleaseCheckConfig[];
  /** The first configuration error; an invalid environment records `unknown`/`invalid-config` and runs no probe. */
  invalid: string | null;
}

export type ReleaseVerificationConfig =
  | { enabled: false; reason?: 'unsupported-layout' }
  | { enabled: true; hold: boolean; environments: ReleaseEnvironmentConfig[] };

type RawRelease = NonNullable<NonNullable<ProjectConfig['verification']>['release']>;
type RawEnvironment = NonNullable<RawRelease['environments']>[string];
type RawCheck = NonNullable<RawEnvironment['checks']>[number];

function clampSeconds(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

/** null when the URL is allowed; otherwise the problem, never echoing the URL (it may hold a password). */
function urlProblem(raw: unknown, allowLoopbackHttp: boolean): string | null {
  if (typeof raw !== 'string' || raw.trim() === '') return 'missing url';
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'url is not a valid URL';
  }
  if (url.username !== '' || url.password !== '') return 'url must not contain a user name or password';
  if (url.protocol === 'https:') return null;
  if (url.protocol === 'http:' && allowLoopbackHttp && LOOPBACK_HOSTS.has(url.hostname)) return null;
  return allowLoopbackHttp
    ? 'url must use https (http only for localhost, 127.0.0.1 or [::1])'
    : 'url must use https';
}

function parseCheck(raw: RawCheck | null | undefined, index: number, seen: Set<string>): ReleaseCheckConfig | string {
  const label = typeof raw?.id === 'string' && raw.id !== '' ? `check "${raw.id}"` : `check #${index + 1}`;
  if (raw === null || typeof raw !== 'object') return `${label}: must be a mapping`;
  if (typeof raw.id !== 'string' || !CHECK_ID_PATTERN.test(raw.id)) {
    return `${label}: id must match ${CHECK_ID_PATTERN.source}`;
  }
  if (seen.has(raw.id)) return `${label}: duplicate check id`;
  seen.add(raw.id);

  const problem = urlProblem(raw.url, true);
  if (problem) return `${label}: ${problem}`;

  const methodRaw = raw.method === undefined ? 'GET' : raw.method;
  const method = typeof methodRaw === 'string' ? methodRaw.toUpperCase() : '';
  if (method !== 'GET' && method !== 'HEAD') return `${label}: method must be GET or HEAD`;

  const expectStatus = raw.expect_status === undefined ? 200 : raw.expect_status;
  if (typeof expectStatus !== 'number' || !Number.isInteger(expectStatus) || expectStatus < 100 || expectStatus > 599) {
    return `${label}: expect_status must be an integer from 100 to 599`;
  }

  let expectBody: string | null = null;
  if (raw.expect_body !== undefined) {
    if (typeof raw.expect_body !== 'string' || raw.expect_body === '' || raw.expect_body.length > MAX_EXPECT_BODY_CHARS) {
      return `${label}: expect_body must be 1 to ${MAX_EXPECT_BODY_CHARS} characters`;
    }
    if (method === 'HEAD') return `${label}: expect_body needs method GET`;
    expectBody = raw.expect_body;
  }

  let revisionHeader: string | null = null;
  if (raw.revision_header !== undefined) {
    if (typeof raw.revision_header !== 'string' || !HEADER_NAME_PATTERN.test(raw.revision_header)) {
      return `${label}: revision_header must be a header name`;
    }
    revisionHeader = raw.revision_header.toLowerCase();
  }

  const timeoutSeconds = clampSeconds(raw.timeout_seconds, DEFAULT_TIMEOUT_SECONDS, MIN_TIMEOUT_SECONDS, MAX_TIMEOUT_SECONDS);
  return {
    id: raw.id,
    url: raw.url as string,
    method,
    expectStatus,
    expectBody,
    revisionHeader,
    timeoutMs: Math.round(timeoutSeconds * 1000),
  };
}

function parseEnvironment(name: string, raw: RawEnvironment | null | undefined): ReleaseEnvironmentConfig {
  const environment: ReleaseEnvironmentConfig = { name, recoveryUrl: null, settleMs: 0, checks: [], invalid: null };
  const fail = (message: string): void => {
    environment.invalid ??= message;
  };
  if (raw === null || raw === undefined) return environment;
  if (typeof raw !== 'object') {
    fail('environment must be a mapping');
    return environment;
  }

  if (raw.recovery_url !== undefined) {
    const problem = urlProblem(raw.recovery_url, false);
    if (problem) fail(`recovery_url: ${problem}`);
    else environment.recoveryUrl = raw.recovery_url;
  }
  environment.settleMs = Math.round(clampSeconds(raw.settle_seconds, 0, 0, MAX_SETTLE_SECONDS) * 1000);

  if (raw.checks !== undefined && !Array.isArray(raw.checks)) {
    fail('checks must be a list');
    return environment;
  }
  const seen = new Set<string>();
  (raw.checks ?? []).slice(0, MAX_CHECKS).forEach((check, index) => {
    const parsed = parseCheck(check, index, seen);
    if (typeof parsed === 'string') fail(parsed);
    else environment.checks.push(parsed);
  });
  return environment;
}

/**
 * `verification.release` of a project. Off unless `enabled: true`; only
 * single-repository GitHub projects are supported (else `unsupported-layout`).
 * At most 10 environments and 10 checks per environment are read; an
 * environment with an invalid check or recovery URL is kept, marked `invalid`.
 * PAN-6944: given `issueId`, an issue that merges through a merge set
 * (`requiresMergeSet`: it spans registered projects) is `unsupported-layout`
 * too, since one PR's merge commit does not say it landed. A failed
 * membership read throws.
 */
export function resolveReleaseVerificationConfig(project: ProjectConfig | null, issueId?: string): ReleaseVerificationConfig {
  const raw = project?.verification?.release;
  if (!project || raw?.enabled !== true) return { enabled: false };
  if (!project.github_repo || project.workspace?.type === 'polyrepo' || (issueId !== undefined && requiresMergeSet(issueId, project))) {
    return { enabled: false, reason: 'unsupported-layout' };
  }
  const environments =
    raw.environments && typeof raw.environments === 'object' && !Array.isArray(raw.environments)
      ? Object.entries(raw.environments).slice(0, MAX_ENVIRONMENTS).map(([name, env]) => parseEnvironment(name, env))
      : [];
  return { enabled: true, hold: raw.hold !== false, environments };
}

/** The configured environment with this name, compared case-insensitively. */
export function findEnvironment(config: ReleaseVerificationConfig, name: string): ReleaseEnvironmentConfig | null {
  if (!config.enabled) return null;
  const wanted = name.toLowerCase();
  return config.environments.find((env) => env.name.toLowerCase() === wanted) ?? null;
}

export type CheckOutcome = 'pass' | 'fail' | 'unknown';
export type CheckReason =
  | 'timeout'
  | 'unreachable'
  | 'revision-missing'
  | 'revision-mismatch'
  | 'status-mismatch'
  | 'body-mismatch'
  | 'budget-exhausted';

export interface CheckResult {
  id: string;
  url: string;
  method: 'GET' | 'HEAD';
  outcome: CheckOutcome;
  reason?: CheckReason;
  status: number | null;
  revision: string | null;
  durationMs: number;
  bodyExcerpt: string;
}

export interface CheckProbe {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  aborted?: boolean;
  error?: string;
  durationMs: number;
}

function headerValue(headers: Record<string, string> | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name) return value;
  }
  return undefined;
}

/** D-7: classify one probe; the first matching rule wins. */
export function classifyReleaseCheck(
  check: ReleaseCheckConfig,
  sha: string,
  probe: CheckProbe,
): Pick<CheckResult, 'outcome' | 'reason' | 'revision'> {
  if (probe.aborted) return { outcome: 'unknown', reason: 'timeout', revision: null };
  if (probe.error !== undefined || probe.status === undefined) {
    return { outcome: 'unknown', reason: 'unreachable', revision: null };
  }

  let revision: string | null = null;
  if (check.revisionHeader) {
    const value = headerValue(probe.headers, check.revisionHeader.toLowerCase());
    if (value === undefined) return { outcome: 'unknown', reason: 'revision-missing', revision: null };
    revision = value.trim().toLowerCase();
    if (!REVISION_PATTERN.test(revision) || !sha.toLowerCase().startsWith(revision)) {
      return {
        outcome: 'unknown',
        reason: 'revision-mismatch',
        revision: redactSensitiveText(revision.slice(0, MAX_REVISION_CHARS)),
      };
    }
  }

  if (probe.status !== check.expectStatus) return { outcome: 'fail', reason: 'status-mismatch', revision };
  if (check.expectBody !== null && !(probe.body ?? '').includes(check.expectBody)) {
    return { outcome: 'fail', reason: 'body-mismatch', revision };
  }
  return { outcome: 'pass', revision };
}

export interface ReleaseCheckDeps {
  fetch?: typeof fetch;
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
  now?: () => number;
}

export interface ReleaseCheckRunResult {
  outcome: 'verified' | 'failed' | 'unknown';
  reason?: string;
  results: CheckResult[];
}

const DEADLINE = Symbol('release-check-deadline');

/** Reads at most {@link MAX_BODY_BYTES} of the body, then cancels the stream. */
async function readCappedBody(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < MAX_BODY_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      const room = MAX_BODY_BYTES - total;
      const chunk = value.byteLength > room ? value.subarray(0, room) : value;
      chunks.push(chunk);
      total += chunk.byteLength;
    }
  } finally {
    reader.cancel().catch(() => undefined);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

async function probeCheck(
  check: ReleaseCheckConfig,
  deadlineMs: number,
  deps: Required<ReleaseCheckDeps>,
): Promise<CheckProbe> {
  const started = deps.now();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<typeof DEADLINE>((resolve) => {
    timer = deps.setTimeout(() => {
      controller.abort();
      resolve(DEADLINE);
    }, deadlineMs);
  });

  const request = (async () => {
    const response = await deps.fetch(check.url, {
      method: check.method,
      redirect: 'manual',
      credentials: 'omit',
      headers: { 'user-agent': 'overdeck-release-check' },
      signal: controller.signal,
    });
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    const body = check.method === 'HEAD' ? '' : await readCappedBody(response);
    return { status: response.status, headers, body };
  })();
  // A request that loses the race may still reject later (abort); never let it go unhandled.
  request.catch(() => undefined);

  try {
    const outcome = await Promise.race([request, deadline]);
    if (outcome === DEADLINE) return { aborted: true, durationMs: deps.now() - started };
    return { ...outcome, durationMs: deps.now() - started };
  } catch (error) {
    if (controller.signal.aborted) return { aborted: true, durationMs: deps.now() - started };
    return { error: error instanceof Error ? error.name : 'error', durationMs: deps.now() - started };
  } finally {
    if (timer !== undefined) deps.clearTimeout(timer);
  }
}

function resultFor(check: ReleaseCheckConfig, fields: Omit<CheckResult, 'id' | 'url' | 'method'>): CheckResult {
  return { id: check.id, url: redactSensitiveText(check.url), method: check.method, ...fields };
}

/**
 * D-6: run the checks of one environment, one after another, against `sha`.
 * `failed` when any check fails; else `unknown` when any check is unknown or
 * the environment is invalid or has no checks; else `verified`.
 */
export async function runReleaseChecks(
  environment: ReleaseEnvironmentConfig,
  sha: string,
  deps: ReleaseCheckDeps = {},
): Promise<ReleaseCheckRunResult> {
  if (environment.invalid !== null) return { outcome: 'unknown', reason: 'invalid-config', results: [] };
  if (environment.checks.length === 0) return { outcome: 'unknown', reason: 'no-checks', results: [] };

  // Resolved per call so fake timers installed after module load still apply.
  const resolved: Required<ReleaseCheckDeps> = {
    fetch: deps.fetch ?? globalThis.fetch,
    setTimeout: deps.setTimeout ?? globalThis.setTimeout,
    clearTimeout: deps.clearTimeout ?? globalThis.clearTimeout,
    now: deps.now ?? (() => Date.now()),
  };

  if (environment.settleMs > 0) {
    await new Promise<void>((resolve) => {
      resolved.setTimeout(resolve, environment.settleMs);
    });
  }

  const budgetStart = resolved.now();
  const results: CheckResult[] = [];
  for (const check of environment.checks) {
    const remaining = RELEASE_CHECK_RUN_BUDGET_MS - (resolved.now() - budgetStart);
    if (remaining <= 0) {
      results.push(
        resultFor(check, { outcome: 'unknown', reason: 'budget-exhausted', status: null, revision: null, durationMs: 0, bodyExcerpt: '' }),
      );
      continue;
    }
    const probe = await probeCheck(check, Math.min(check.timeoutMs, remaining), resolved);
    const classified = classifyReleaseCheck(check, sha, probe);
    results.push(
      resultFor(check, {
        outcome: classified.outcome,
        ...(classified.reason ? { reason: classified.reason } : {}),
        status: probe.status ?? null,
        revision: classified.revision,
        durationMs: probe.durationMs,
        bodyExcerpt: probe.body ? redactSensitiveText(probe.body).slice(0, MAX_BODY_EXCERPT_CHARS) : '',
      }),
    );
  }

  const failed = results.find((result) => result.outcome === 'fail');
  if (failed) return { outcome: 'failed', reason: failed.reason, results };
  const unknown = results.find((result) => result.outcome === 'unknown');
  if (unknown) return { outcome: 'unknown', reason: unknown.reason, results };
  return { outcome: 'verified', results };
}
