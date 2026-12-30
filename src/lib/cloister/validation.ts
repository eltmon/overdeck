/**
 * Merge Validation - Validation utilities for merge completeness
 *
 * Validates that merged code:
 * - Has no conflict markers
 * - Builds successfully
 * - Passes all tests
 */

import { exec } from 'child_process';
import { promisify } from 'util';
import { join } from 'path';
import { Effect } from 'effect';
import type { QualityGateConfig, TemplatePlaceholders } from '../workspace-config.js';
import { replacePlaceholders } from '../workspace-config.js';
import { loadConfigSync } from '../config.js';
import { GitError } from '../errors.js';
import {
  acquireQualityGateAdmission,
  type QualityGateAdmissionHandle,
} from './quality-gate-admission.js';
import { admittedAloneMessage, cpuBypassedMessage, describeMemoryWait, describeWait } from './gate-admission-run.js';
import { startPeakRssSampler, type PeakRssSampler } from '../system-health/process-tree-rss.js';
import { ensureGateContainerRunning } from './container-gate-readiness.js';
import { gateInstallCommand } from '../workspace-manager/dependency-install.js';

const execAsync = promisify(exec);
const DASHBOARD_RUNTIME_ENV_KEYS = ['API_PORT', 'PORT', 'DASHBOARD_URL'] as const;
/**
 * PAN-3902: gates run from the dashboard (or its verification worker), whose
 * env carries host boot state such as OVERDECK_NO_RESUME or
 * OVERDECK_TERMINAL_BACKEND. A gate command inheriting it makes the result
 * depend on how the dashboard booted, not on the diff. Every OVERDECK_* key is
 * dropped except these, which locate the host rather than describe its state.
 */
const GATE_INHERITED_OVERDECK_ENV_KEYS: ReadonlySet<string> = new Set(['OVERDECK_HOME']);

function clipGateStream(stream: string, limit: number): string {
  const signal = stream
    .split('\n')
    .filter(line => !/^\s*(?:hint|warning):\s/i.test(line))
    .join('\n');
  if (signal.length <= limit) return signal;

  const headLength = Math.floor(limit / 2);
  const tailLength = limit - headLength;
  return `${signal.slice(0, headLength)}\n…(${signal.length - limit} chars elided)…\n${signal.slice(-tailLength)}`;
}

function formatGatePreview(stdout: string, stderr: string): string {
  return [clipGateStream(stdout, 4000), clipGateStream(stderr, 2000)]
    .filter(Boolean)
    .join('\n--- stderr ---\n');
}

function formatGateOutput(stdout: string, stderr: string): string {
  return [stdout, stderr].filter(Boolean).join('\n--- stderr ---\n');
}

function buildQualityGateEnv(
  gateEnv: Record<string, string> | undefined,
  workspaceEnv?: Record<string, string>,
  projectEnv?: Record<string, string>,
): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of DASHBOARD_RUNTIME_ENV_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(gateEnv ?? {}, key) && !Object.prototype.hasOwnProperty.call(workspaceEnv ?? {}, key)) {
      delete env[key];
    }
  }
  // A gate that needs one of these sets it in gate.env, which is spread last.
  for (const key of Object.keys(env)) {
    if (key.startsWith('OVERDECK_') && !GATE_INHERITED_OVERDECK_ENV_KEYS.has(key)) {
      delete env[key];
    }
  }
  // PAN-1678: verification and ship builds run `npm run build` as a quality
  // gate, which by default includes the heavy ~10-core build:docs-index job
  // (a docs *search* index, irrelevant to whether the issue's code
  // compiles/tests). Run concurrently across agents it stampedes the host to
  // OOM. Default it off for every gate command so gate builds stay cheap; a
  // gate may still opt back in via gate.env. The skip mechanism lives in
  // scripts/build-post-cli.mjs (PAN-1659). Release/publish builds the index
  // through a separate path (build-for-publish.mjs) that never sets this.
  // PAN-5061: the project's secrets sit under the workspace .env and gate.env.
  // PAN-5062: workspaceEnv (the opted-in workspace .env) sits between the host
  // env and gate.env, so a gate can still override a workspace-wide default.
  return { SKIP_DOCS_INDEX: '1', ...env, ...projectEnv, ...workspaceEnv, ...gateEnv };
}

/** The gate's project secrets (PAN-5061 FR-10); `{}` on any error, logged without values. */
async function gateProjectEnv(issueId: string | undefined, projectPath: string): Promise<Record<string, string>> {
  try {
    const { projectLaunchEnv } = await import('../projects/launch-env.js');
    return await projectLaunchEnv({ issueId, cwd: projectPath });
  } catch (error) {
    console.warn(`[project-env] gate project secrets skipped for ${issueId ?? projectPath}: ${(error as Error).message}`);
    return {};
  }
}

/**
 * Detailed validation failure information
 */
export interface ValidationFailure {
  /** Type of failure: conflict, build, or test */
  type: 'conflict' | 'build' | 'test';
  /** Files affected (for conflicts) */
  files?: string[];
  /** Error message or output */
  message: string;
}

/**
 * Result of validation execution
 */
export interface ValidationResult {
  /** Overall validation success */
  success: boolean;
  /** Validation passed (or skipped — check `skipped` to distinguish) */
  valid: boolean;
  /** Validation was skipped (no validation script found) */
  skipped?: boolean;
  /** Conflict markers detected */
  conflictMarkersFound: boolean;
  /** Build result */
  buildPassed: boolean | null; // null if not run
  /** Test result */
  testsPassed: boolean | null; // null if not run
  /** List of failures */
  failures: ValidationFailure[];
  /** Raw validation output */
  output: string;
  /** Error message if validation script itself failed */
  error?: string;
}

async function autoRevertMergeBody(projectPath: string): Promise<boolean> {
  console.log(`[validation] Auto-reverting merge in ${projectPath}`);

  try {
    // Get current commit before revert (for logging)
    const { stdout: beforeCommit } = await execAsync('git rev-parse HEAD', {
      cwd: projectPath,
    });

    // Use ORIG_HEAD — git sets this to pre-merge HEAD at merge time.
    // Handles fast-forwards, multi-commit merges, and any commits
    // added to main between task start and merge execution.
    await execAsync('git reset --hard ORIG_HEAD', {
      cwd: projectPath,
    });

    // Get new HEAD after revert (for logging)
    const { stdout: afterCommit } = await execAsync('git rev-parse HEAD', {
      cwd: projectPath,
    });

    console.log(
      `[validation] ✓ Auto-revert successful: ${beforeCommit.trim()} -> ${afterCommit.trim()} (via ORIG_HEAD)`
    );

    return true;
  } catch (error: any) {
    console.error(`[validation] ✗ Auto-revert failed:`, error.message);
    return false;
  }
}

/**
 * Result of a single quality gate execution
 */
export interface QualityGateResult {
  /** Gate name from projects.yaml */
  name: string;
  /** Whether the gate passed */
  passed: boolean;
  /** Whether the gate was required */
  required: boolean;
  /** Gate output (stdout + stderr) */
  output: string;
  /** Duration in milliseconds */
  durationMs: number;
  /** Error message if gate failed */
  error?: string;
  /** PAN-2461: the gate could not run at all (e.g. its container is not running).
   *  Callers must treat this as retryable infrastructure failure — never as a
   *  code failure, and never count it against verification attempt budgets. */
  infraUnavailable?: boolean;
  /** PAN-5950: with `infraUnavailable`, the gate's workspace stack is broken
   *  (its container is missing or would not start), so a rebuild may help. */
  stackBroken?: boolean;
  /** PAN-4590: the gate checked nothing (e.g. Semgrep missing or failed). Always
   *  paired with `passed: true, required: false`; `error` carries the reason. */
  skipped?: boolean;
  /** PAN-4590: keep `output` in the artifact even though the gate passed
   *  (a sast row that lists new suppressions or repos it could not scan). */
  keepOutput?: boolean;
}

/**
 * Options for running quality gates
 */
export interface QualityGateRunOptions {
  /** Issue identity included in admission logs and durable worker state. */
  issueId?: string;
  /** PAN-5061: project secrets for gate env; resolved from projectPath when undefined. */
  projectEnv?: Record<string, string>;
  /** Whether the workspace is remote (SSH) */
  isRemote?: boolean;
  /** VM name for SSH connections (required when isRemote is true) */
  vmName?: string;
  /** Template placeholders for resolving container names (e.g., {{FEATURE_FOLDER}}) */
  placeholders?: TemplatePlaceholders;
  /** PAN-5062: the opted-in workspace .env, merged into host gates only —
   *  container and remote (fly ssh) gates never see it. */
  workspaceEnv?: Record<string, string>;
  /** PAN-2487: mirror of the human-readable gate progress lines (start/pass/fail
   *  per gate), e.g. into the per-issue ship log so the UI can show live progress. */
  onLog?: (line: string) => void;
  /** PAN-2665: structured live-progress hooks — fired when a gate starts and
   *  when its result is known, so the verification artifact can be written
   *  incrementally and the dashboard's Test/Lint node can render gates live. */
  onGateStart?: (name: string) => void;
  onGateResult?: (result: QualityGateResult) => void;
  /** PAN-2665: raw stdout/stderr chunks from the RUNNING gate, streamed as
   *  they arrive so the Test/Lint panel can show a live output tail. */
  onGateOutput?: (name: string, chunk: string) => void;
  /**
   * PAN-4531: asked before each gate starts, so before it requests CPU
   * admission. True ends the run with the results so far; the caller knows why.
   */
  shouldStop?: () => Promise<boolean>;
  /**
   * PAN-6115: true when the caller just installed this workspace's dependencies.
   * The `install` gate then does not queue for a slot. With most package managers
   * it has nothing left to do; a command that always installs again (`npm ci`)
   * costs the same as the install before it, which never queued either.
   */
  dependenciesInstalled?: boolean;
  /** Durable worker phase update; queued time does not consume execution timeout. */
  onAdmissionPhase?: (state: {
    phase: 'queued' | 'running';
    gateName: string;
    attempt: number;
    admittedAt?: string;
  }) => void;
}

// PAN-2669: gate child processes must never outlive their gate. exec's
// built-in timeout kills only the direct `sh -c` child; vitest fork workers
// survive, hold the inherited stdio pipes, and the gate's await never
// resolves — orphaned trees then accumulate across dashboard restarts. Gates
// run detached (own process group); a watchdog group-kills at timeout+grace
// so the pipes close and the await settles, and shutdown reaps every group.
const GATE_TIMEOUT_MS = 20 * 60 * 1000; // 20 min per gate (PAN-1989: near-total renames select ~the whole suite)
const GATE_WATCHDOG_GRACE_MS = 30_000;
const activeGateProcessGroups = new Map<number, NodeJS.Timeout>();

function registerGateProcessGroup(pid: number | undefined): number | undefined {
  if (!pid || process.platform === 'win32') return undefined;
  const watchdog = setTimeout(() => {
    console.warn(`[quality-gate] process group ${pid} exceeded timeout+grace — killing group (PAN-2669)`);
    killGateProcessGroup(pid);
  }, GATE_TIMEOUT_MS + GATE_WATCHDOG_GRACE_MS);
  watchdog.unref();
  activeGateProcessGroups.set(pid, watchdog);
  return pid;
}

function killGateProcessGroup(pgid: number | undefined): void {
  if (!pgid) return;
  const watchdog = activeGateProcessGroups.get(pgid);
  if (watchdog) clearTimeout(watchdog);
  activeGateProcessGroups.delete(pgid);
  try { process.kill(-pgid, 'SIGKILL'); } catch { /* group already gone */ }
}

/** PAN-2669: reap every live gate process group — called on server shutdown so
 *  restarts never orphan vitest/build trees. */
export function killAllGateProcessGroups(): number {
  const count = activeGateProcessGroups.size;
  for (const pgid of [...activeGateProcessGroups.keys()]) killGateProcessGroup(pgid);
  return count;
}

/**
 * Default quality gates used when no quality_gates config exists in projects.yaml.
 * Runs typecheck → lint → changed-file tests sequentially (bail on first failure).
 * Heavy e2e/browser suites belong in project-specific CI-only or @slow tiers.
 */
export const DEFAULT_GATES: Record<string, QualityGateConfig> = {
  typecheck: { command: 'npm run typecheck 2>&1' },
  lint: { command: 'npm run lint 2>&1' },
  test: {
    command: 'OVERDECK_VERIFICATION=1 npx vitest run --changed {{CHANGED_BASE}} && npm --prefix ./src/dashboard/frontend run test -- src/lib/__tests__/issueActions.test.ts src/lib/__tests__/issueActions.no-actions-lost.test.ts src/lib/__tests__/issueActions.parity.test.tsx',
  },
};

/**
 * The shell text of a host gate. Built after admission, because the install form depends on the
 * files on disk (PAN-8058). Wrapped in `nice -n 19 sh -c '<cmd>'` so a CPU-bound build
 * (tsdown/vite) can't starve the dashboard process that is its parent — when it does, the
 * event-loop tick check reports 600ms+ "stalls" that are really just scheduler delay.
 */
function hostGateCommand(name: string, command: string, cwd: string, onLog?: (line: string) => void): string {
  const toRun = gateInstallCommand(command, cwd);
  if (toRun !== command) {
    console.log(`[quality-gate] "${name}" runs: ${toRun}`);
    onLog?.(`${name} runs: ${toRun}`);
  }
  if (process.platform === 'win32') return toRun;
  return `nice -n 19 sh -c '${toRun.replace(/'/g, `'\\''`)}'`;
}

/**
 * Run the configured quality gates for a phase. Per-gate failures are
 * aggregated into the returned array; it rejects only on invalid remote
 * options (missing or unsafe `vmName`/`projectPath`).
 */
export async function runQualityGates(
  gates: Record<string, QualityGateConfig>,
  projectPath: string,
  phase: 'pre_push' | 'post_push' = 'pre_push',
  opts: QualityGateRunOptions = {}
): Promise<QualityGateResult[]> {
  if (opts.isRemote && !opts.vmName) {
    throw new Error('Remote workspace requires vmName');
  }
  if (opts.isRemote && opts.vmName) {
    // Validate vmName and projectPath to prevent shell injection.
    // Both are controlled by Overdeck config, but explicit validation
    // catches any accidental or malicious values before they reach the shell.
    if (!/^[a-z0-9][a-z0-9-]*$/.test(opts.vmName)) {
      throw new Error(`Invalid vmName for SSH: ${opts.vmName}`);
    }
    if (!/^[a-zA-Z0-9/_\-.]+$/.test(projectPath)) {
      throw new Error(`Workspace path contains unsafe characters: ${projectPath}`);
    }
  }
  const results: QualityGateResult[] = [];
  // PAN-5061 D-8: host-run command gates get their project's secrets; remote gates do not resolve them.
  // Resolved on the first command gate only, so an http_health-only run does no project lookup.
  let projectEnv = opts.projectEnv ?? (opts.isRemote ? {} : undefined);

  for (const [name, gate] of Object.entries(gates)) {
    const gatePhase = gate.phase || 'pre_push';
    if (gatePhase !== phase) continue;

    if (await opts.shouldStop?.()) {
      console.log(`[quality-gate] Run already decided — not starting "${name}" or any later gate`);
      break;
    }

    const required = gate.required !== false; // default true
    const cwd = gate.path ? join(projectPath, gate.path) : projectPath;

    console.log(`[quality-gate] Running "${name}" (${required ? 'required' : 'optional'}) in ${cwd}`);
    opts.onLog?.(`Running gate "${name}"${required ? '' : ' (optional)'}…`);
    opts.onGateStart?.(name);
    const startTime = Date.now();

    if (gate.type === 'http_health') {
      // HTTP health checks do not consume a CPU admission slot, but they do
      // start the supervised worker's execution timeout immediately.
      opts.onAdmissionPhase?.({
        phase: 'running', gateName: name, attempt: 1, admittedAt: new Date().toISOString(),
      });
      const result = await runHttpHealthGate(name, gate, required);
      results.push(result);
      opts.onGateResult?.(result);
      if (!result.passed && required) {
        console.log(`[quality-gate] ✗ Required gate "${name}" failed — stopping`);
        break;
      }
      continue;
    }

    // Command gate (default)

    // PAN-666: substitute {{...}} placeholders into the gate command before
    // resolving it for any execution path. This is what lets a test gate opt into
    // changed-file scoping via `vitest run --changed {{CHANGED_BASE}}` so it runs
    // only the tests affected by the PR and skips pre-existing failures in files
    // the change never touched.
    const command = opts.placeholders
      ? replacePlaceholders(gate.command, opts.placeholders)
      : gate.command;

    // PAN-5062: gate.env values accept the same {{...}} placeholders as
    // gate.command, e.g. DBT_SCHEMA: "dev_{{FEATURE_IDENT}}".
    const gateEnv = gate.env && opts.placeholders
      ? Object.fromEntries(Object.entries(gate.env).map(([k, v]) => [k, replacePlaceholders(v, opts.placeholders!)]))
      : gate.env;

    // For remote workspaces, build and validate the SSH command BEFORE entering
    // the try/catch so validation errors propagate as real errors (not gate failures).
    const isRemote = opts.isRemote && opts.vmName;
    let resolvedCommand: string;
    if (isRemote) {
      // Validate cwd (which may include gate.path) — not just the base projectPath.
      // A gate.path like "frontend;rm -rf /" would produce an unsafe cwd after join.
      if (!/^[a-zA-Z0-9/_\-.]+$/.test(cwd)) {
        throw new Error(`Gate "${name}" path resolves to unsafe characters for SSH: ${cwd}`);
      }
      // Validate the command doesn't contain double quotes — a " in the command would
      // end the SSH double-quoted string and allow local command injection:
      //   ssh host "cd /path && legit; injected"  ← breaks when command contains "
      if (command.includes('"')) {
        throw new Error(`Gate "${name}" command contains double quotes which are unsafe in SSH context`);
      }
      const flyAppName = loadConfigSync().remote?.fly?.app ?? 'pan-workspaces';
      resolvedCommand = `fly ssh console -a ${flyAppName} -C "cd ${cwd} && ${command}"`;
    } else if (gate.container && gate.container_name) {
      // Run inside Docker container — resolve container name from placeholders
      let containerName = gate.container_name;
      if (opts.placeholders) {
        containerName = replacePlaceholders(containerName, opts.placeholders);
      }
      // PAN-2461: a missing container previously burned verification attempts as a
      // fake check failure ("frontend-lint failed" in 33ms because docker exec had
      // no target). PAN-5809: a stopped container's stack is started first
      // (`docker compose start`); one that still is not running reports
      // infra-unavailable with the reason.
      const readiness = await ensureGateContainerRunning(containerName, projectPath);
      if (!readiness.ready) {
        console.log(`[quality-gate] ⚠ "${name}" skipped: ${readiness.reason} (infra-unavailable, does not count as a check failure)`);
        results.push({
          name, passed: false, required,
          output: readiness.reason,
          durationMs: Date.now() - startTime,
          error: readiness.reason,
          infraUnavailable: true,
          stackBroken: readiness.stackBroken,
        });
        opts.onGateResult?.(results[results.length - 1]!);
        if (required) break;
        continue;
      }
      // Use -w to set working directory inside the container.
      // The container mounts workspace code at /workspaces/feature/<subdir>,
      // so map the gate.path (e.g., 'fe') to the container's working directory.
      const containerWorkdir = gate.path ? `/workspaces/feature/${gate.path}` : '/workspaces/feature';
      // Pass gate.env as -e flags so env vars reach the container process
      const envFlags = gateEnv
        ? Object.entries(gateEnv).map(([k, v]) => `-e ${k}="${v}"`).join(' ')
        : '';
      resolvedCommand = `docker exec ${envFlags} -w "${containerWorkdir}" "${containerName}" ${command}`;
      console.log(`[quality-gate] Running in container: ${containerName} (workdir: ${containerWorkdir})`);
    } else {
      resolvedCommand = command; // PAN-8058: `hostGateCommand` builds it directly before it runs.
    }
    // When running in container, don't set host cwd (irrelevant)
    const useHostCwd = !isRemote && !(gate.container && gate.container_name);

    projectEnv ??= await gateProjectEnv(opts.issueId, projectPath);

    // PAN-2461: gates may declare `retry: N` — CI-parity for suites with known
    // order-dependent flakes. A pass on any attempt is a pass.
    const maxAttempts = 1 + Math.max(0, gate.retry ?? 0);
    let lastError: any = null;
    let passedGate = false;
    let passOutput = '';
    // PAN-4531: a run decided while this gate waited for admission, or between
    // its retries, does not start the command; the slot is released at once.
    let stopped = false;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (attempt > 1 && await opts.shouldStop?.()) {
        stopped = true;
        break;
      }
      let gatePgid: number | undefined;
      let admission: QualityGateAdmissionHandle | null = null;
      let sampler: PeakRssSampler | null = null;
      try {
        const skipQueue = opts.dependenciesInstalled === true && name === 'install' && !gate.container;
        if (!isRemote && !skipQueue) {
          const identity = `${opts.issueId ?? 'unscoped'} gate="${name}" attempt=${attempt}/${maxAttempts} workspace=${cwd}`;
          console.log(`[quality-gate] Queued for CPU admission: ${identity}`);
          opts.onLog?.(`Queued ${name} for CPU admission…`);
          opts.onAdmissionPhase?.({ phase: 'queued', gateName: name, attempt });
          admission = await acquireQualityGateAdmission({
            issueId: opts.issueId,
            workspacePath: cwd,
            gateName: name,
            attempt,
            // PAN-5248 D13: the raw command, so per-run placeholders never fragment the key.
            footprintKey: `gate:${name}:${gate.command}`,
            // FR-12: a container gate's memory never shows in the host tree; reserve all of it.
            ...(gate.container && gate.container_name ? { fullReservation: true } : {}),
          }, {
            onWaiting: (reason) => {
              if (reason.kind === 'memory') {
                console.log(`[quality-gate] Waiting for memory: ${identity} ${describeMemoryWait(reason)}`);
                opts.onLog?.(`Waiting for memory before ${name}…`);
                return;
              }
              // PAN-5285: every wait reason reaches the run log, so a stalled queue is visible.
              console.log(`[quality-gate] ${describeWait(reason)}: ${identity}`);
              opts.onLog?.(`${name} ${describeWait(reason)}…`);
            },
          });
          console.log(`[quality-gate] Admitted (slot ${admission.slot + 1}/${admission.slots}): ${identity}`);
          if (admission.admittedAlone) {
            console.log(admittedAloneMessage(identity, admission.footprintBytes));
            opts.onLog?.(`${name} admitted alone after waiting past the bypass bound`);
          }
          if (admission.cpuBypassed) {
            console.log(cpuBypassedMessage(identity));
            opts.onLog?.(`${name} admitted beside a running gate: it has waited on CPU past the bypass bound`);
          }
          if (await opts.shouldStop?.()) {
            stopped = true;
            break;
          }
          opts.onAdmissionPhase?.({
            phase: 'running',
            gateName: name,
            attempt,
            admittedAt: admission.admittedAt,
          });
        } else {
          opts.onAdmissionPhase?.({
            phase: 'running', gateName: name, attempt, admittedAt: new Date().toISOString(),
          });
        }

        // PAN-5062/PAN-5061: workspaceEnv and the project secrets merge into host
        // gates only — container (-e flags, computed above) and remote (fly ssh) gates never see them.
        const env = buildQualityGateEnv(gateEnv, useHostCwd ? opts.workspaceEnv : undefined, useHostCwd ? projectEnv : undefined);
        if (admission) env.OVERDECK_GATE_ADMITTED = '1';
        const execPromise = execAsync(useHostCwd ? hostGateCommand(name, command, cwd, opts.onLog) : resolvedCommand, {
          cwd: useHostCwd ? cwd : undefined,
          env,
          maxBuffer: 10 * 1024 * 1024, // 10MB
          timeout: GATE_TIMEOUT_MS,
          // PAN-2669: own process group so timeout/shutdown can kill the WHOLE
          // tree. exec's timeout kills only the direct `sh -c` child; vitest
          // fork workers survive holding the stdio pipes, the await never
          // resolves, and orphaned trees accumulate for hours.
          ...(process.platform !== 'win32' ? { detached: true } : {}),
        });
        gatePgid = registerGateProcessGroup(execPromise.child.pid);
        // PAN-5248 D6: host gates measure their tree's peak RSS for the next estimate.
        if (useHostCwd && execPromise.child.pid !== undefined) sampler = startPeakRssSampler(execPromise.child.pid);
        // PAN-2665: tee the child's output to the live-progress sink without
        // altering the buffered result promisify(exec) collects.
        if (opts.onGateOutput) {
          execPromise.child.stdout?.on('data', (chunk) => opts.onGateOutput!(name, String(chunk)));
          execPromise.child.stderr?.on('data', (chunk) => opts.onGateOutput!(name, String(chunk)));
        }
        const { stdout, stderr } = await execPromise;
        passedGate = true;
        passOutput = formatGatePreview(stdout, stderr);
        const peak = await sampler?.stop() ?? null;
        if (admission && peak !== null) await admission.recordPeak(peak);
      } catch (error: any) {
        lastError = error;
        // D7: only a gate that exited on its own records a peak; timeouts and signals do not.
        const peak = await sampler?.stop() ?? null;
        if (admission && peak !== null && typeof error?.code === 'number' && !error.killed && !error.signal) {
          await admission.recordPeak(peak);
        }
        if (attempt < maxAttempts) {
          console.log(`[quality-gate] ✗ "${name}" failed attempt ${attempt}/${maxAttempts} — retrying (gate declares retry: ${gate.retry})`);
          opts.onLog?.(`↻ ${name} failed attempt ${attempt}/${maxAttempts} — retrying`);
        }
      } finally {
        await sampler?.stop();
        killGateProcessGroup(gatePgid);
        try { await admission?.release(); } catch (error) {
          console.warn(`[quality-gate] Failed to release CPU admission for ${opts.issueId ?? 'unscoped'} gate="${name}": ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (passedGate) break;
    }

    if (stopped) {
      console.log(`[quality-gate] Run already decided — not running "${name}" or any later gate`);
      break;
    }

    if (passedGate) {
      const durationMs = Date.now() - startTime;
      console.log(`[quality-gate] ✓ "${name}" passed (${durationMs}ms)`);
      opts.onLog?.(`✓ ${name} passed (${Math.round(durationMs/1000)}s)`);
      results.push({
        name,
        passed: true,
        required,
        output: passOutput,
        durationMs,
      });
      opts.onGateResult?.(results[results.length - 1]!);
    } else {
      const error: any = lastError;
      const durationMs = Date.now() - startTime;
      const output = formatGateOutput(error.stdout || '', error.stderr || '');
      console.log(`[quality-gate] ✗ "${name}" failed (${durationMs}ms): ${error.message?.slice(0, 200)}`);
      opts.onLog?.(`✗ ${name} FAILED (${Math.round(durationMs/1000)}s): ${error.message?.slice(0, 160)}`);
      results.push({
        name,
        passed: false,
        required,
        output,
        durationMs,
        error: error.message?.slice(0, 500),
      });
      opts.onGateResult?.(results[results.length - 1]!);

      if (required) {
        console.log(`[quality-gate] ✗ Required gate "${name}" failed — stopping`);
        break;
      }
    }
  }

  const passed = results.filter(r => r.passed).length;
  const failed = results.filter(r => !r.passed).length;
  console.log(`[quality-gate] Complete: ${passed} passed, ${failed} failed out of ${results.length} gates`);

  return results;
}

/**
 * Run an HTTP health check gate (for post-push deployment verification)
 */
async function runHttpHealthGate(
  name: string,
  gate: QualityGateConfig,
  required: boolean
): Promise<QualityGateResult> {
  const url = gate.url;
  if (!url) {
    return {
      name,
      passed: false,
      required,
      output: '',
      durationMs: 0,
      error: 'http_health gate missing url',
    };
  }

  const waitSeconds = gate.wait || 120;
  const expectStatus = gate.expect_status || 200;
  const startTime = Date.now();

  console.log(`[quality-gate] Waiting ${waitSeconds}s for deployment, then checking ${url}`);

  // Wait for deployment
  await new Promise(resolve => setTimeout(resolve, waitSeconds * 1000));

  try {
    const { stdout } = await execAsync(
      `curl -sL -o /dev/null -w '%{http_code}' --max-time 30 '${url}'`,
      { timeout: 60 * 1000 }
    );

    const statusCode = parseInt(stdout.trim(), 10);
    const passed = statusCode === expectStatus;
    const durationMs = Date.now() - startTime;

    console.log(`[quality-gate] Health check ${url}: ${statusCode} (expected ${expectStatus}) — ${passed ? 'PASS' : 'FAIL'}`);

    return {
      name,
      passed,
      required,
      output: `HTTP ${statusCode} from ${url}`,
      durationMs,
      error: passed ? undefined : `Expected HTTP ${expectStatus}, got ${statusCode}`,
    };
  } catch (error: any) {
    return {
      name,
      passed: false,
      required,
      output: error.message || '',
      durationMs: Date.now() - startTime,
      error: `Health check failed: ${error.message?.slice(0, 200)}`,
    };
  }
}

// ─── Effect API ──────────────────────────────────────────────────────────────

/**
 * Effect variant of {@link autoRevertMerge}. Surfaces git failure through a
 * typed {@link GitError} channel instead of returning `false` silently.
 */
export const autoRevertMerge = (
  projectPath: string,
): Effect.Effect<void, GitError> =>
  Effect.tryPromise({
    try: async () => {
      const ok = await autoRevertMergeBody(projectPath);
      if (!ok) throw new Error('autoRevertMerge returned false');
    },
    catch: (cause) =>
      new GitError({
        command: ['git', 'reset', '--hard', 'ORIG_HEAD'],
        stderr: cause instanceof Error ? cause.message : String(cause),
        exitCode: -1,
        cause,
      }),
  });
