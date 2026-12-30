/**
 * PAN-4590: run the built-in Semgrep `sast` gate for a workspace.
 *
 * Per repo root: diff against `merge-base origin/<target> HEAD` (working tree),
 * scan only the added/modified/renamed files with the managed Semgrep binary,
 * and keep findings on added lines (sast-gate.ts). Each scan holds a quality
 * gate admission slot, runs in its own process group, and is killed with the
 * group at `security.semgrep.timeout_seconds`.
 *
 * This function never throws. Off (or Semgrep disabled) returns null and runs
 * nothing; every other problem becomes a skipped, non-required result.
 */

import { execFile, spawn } from 'child_process';
import { access, cp, mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import { constants } from 'fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'path';
import { promisify } from 'util';
import { hostGitEnv } from '../git/folder-git.js';
import { getAgentTmpDir } from '../agent-tmpdir.js';
import { buildChildEnv, redactEnvValues } from '../child-env.js';
import type { SemgrepTier } from '../config-yaml/semgrep.js';
import { forgeFromRemoteUrl, type WorkspaceRepoRoot } from '../project-repos.js';
import { isKeyedRoot } from '../workspace-root-layout.js';
import { getForgeAdapter } from '../forge.js';
import { workspaceRootGitEnv } from '../git/trusted-git-env.js';
import { SEMGREP_QUIET_ENV, managedSemgrepPath, semgrepToolsDir } from '../semgrep/install.js';
import { loadSemgrepPlatformContext, type SemgrepPlatformContext } from '../semgrep/platform.js';
import { targetRefOf } from '../projects/stays-local.js';
import { acquireQualityGateAdmission } from './quality-gate-admission.js';
import {
  buildSemgrepArgv,
  buildSemgrepCiArgv,
  classifySemgrepExit,
  decideSastGate,
  detectSuppressionChanges,
  filterFindingsToAddedLines,
  parseSemgrepJsonReport,
  parseUnifiedDiff,
  resolveSastGateMode,
  SAST_GATE_NAME,
  SAST_LATEST_RELATIVE_PATH,
  severityMeetsThreshold,
  type SastFinding,
  type SastLatestRecord,
  type SastRepoRecord,
  type SastSuppression,
} from './sast-gate.js';
import type { QualityGateResult } from './validation.js';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

export interface ScannerOutcome {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Set when the process could not be started or its output overflowed. */
  error?: string;
}

export type RunScanner = (
  binary: string,
  argv: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
) => Promise<ScannerOutcome>;

type SpawnFn = typeof spawn;

/**
 * Run the scanner in its own process group and kill the whole group at the
 * timeout (PAN-2669: killing only the direct child leaves workers behind).
 */
export function runScannerProcess(
  binary: string,
  argv: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
  deps: { spawn?: SpawnFn; kill?: (pid: number, signal: NodeJS.Signals) => void } = {},
): Promise<ScannerOutcome> {
  const spawnFn = deps.spawn ?? spawn;
  const kill = deps.kill ?? ((pid, signal) => process.kill(pid, signal));
  const ownGroup = process.platform !== 'win32';
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let bytes = 0;
    let timedOut = false;
    let overflow = false;
    let settled = false;
    const finish = (outcome: ScannerOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    let child: ReturnType<SpawnFn>;
    try {
      child = spawnFn(binary, argv, { cwd: opts.cwd, env: opts.env, stdio: ['ignore', 'pipe', 'pipe'], detached: ownGroup });
    } catch (err) {
      resolve({ exitCode: null, stdout: '', stderr: '', timedOut: false, error: err instanceof Error ? err.message : String(err) });
      return;
    }
    const killGroup = () => {
      const pid = child.pid;
      if (!pid) return;
      try { kill(ownGroup ? -pid : pid, 'SIGKILL'); } catch { /* already gone */ }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, opts.timeoutMs);
    const collect = (chunk: Buffer | string, into: 'stdout' | 'stderr') => {
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT_BYTES) {
        if (!overflow) { overflow = true; killGroup(); }
        return;
      }
      if (into === 'stdout') stdout += String(chunk);
      else stderr += String(chunk);
    };
    child.stdout?.on('data', (chunk) => collect(chunk, 'stdout'));
    child.stderr?.on('data', (chunk) => collect(chunk, 'stderr'));
    child.on('error', (err) => finish({ exitCode: null, stdout, stderr, timedOut, error: err.message }));
    child.on('close', (code) => finish({
      exitCode: code,
      stdout,
      stderr,
      timedOut,
      ...(overflow ? { error: `output exceeded ${MAX_OUTPUT_BYTES} bytes` } : {}),
    }));
  });
}

export interface SastRunDeps {
  loadPlatformContext?: () => Promise<SemgrepPlatformContext>;
  binaryPath?: string;
  binaryExists?: (path: string) => Promise<boolean>;
  git?: (cwd: string, args: string[]) => Promise<string>;
  runScanner?: RunScanner;
  createPlatformClone?: (input: PlatformCloneInput) => Promise<PlatformClone>;
  resolvePlatformArtifact?: (input: PlatformArtifactInput) => Promise<PlatformArtifact | undefined>;
  acquireAdmission?: typeof acquireQualityGateAdmission;
  writeRecord?: (path: string, record: SastLatestRecord) => Promise<void>;
  scannerBaseEnv?: NodeJS.ProcessEnv;
  now?: () => number;
  log?: (line: string) => void;
}

export interface SastRunOptions {
  issueId: string;
  workspacePath: string;
  repoRoots: readonly WorkspaceRepoRoot[];
  /** `verification.sast` from projects.yaml. */
  projectOverride: unknown;
  logPrefix: string;
  onAdmissionPhase?: (state: { phase: 'queued' | 'running'; gateName: string; attempt: number; admittedAt?: string }) => void;
}

async function defaultGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd, env: await hostGitEnv(cwd), encoding: 'utf-8', timeout: GIT_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES,
  });
  return stdout;
}

async function defaultBinaryExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function defaultWriteRecord(path: string, record: SastLatestRecord): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(record, null, 2)}\n`);
}

export interface PlatformScanMetadata {
  repoName: string;
  repoUrl?: string;
  branch: string;
  commit: string;
  prId?: string;
  jobUrl?: string;
}

const SEMGREP_CI_DETECTOR_KEYS = [
  'GITHUB_ACTIONS',
  'GITLAB_CI',
  'CIRCLECI',
  'JENKINS_URL',
  'BITBUCKET_BUILD_NUMBER',
  'BUILD_BUILDID',
  'BUILDKITE',
  'TRAVIS',
] as const;

/** Child env: sanitized, quiet, metrics-off, and authenticated only for Platform scans. */
export function sastScannerEnv(
  tier: SemgrepTier,
  token?: string,
  appUrl?: string,
  base: NodeJS.ProcessEnv = process.env,
  metadata?: PlatformScanMetadata,
): NodeJS.ProcessEnv {
  const overrides = {
    ...SEMGREP_QUIET_ENV,
    SEMGREP_SETTINGS_FILE: join(semgrepToolsDir(), 'settings.yml'),
    SEMGREP_LOG_FILE: join(semgrepToolsDir(), 'semgrep.log'),
    OVERDECK_GATE_ADMITTED: '1',
    ...(tier === 'platform' && token ? { SEMGREP_APP_TOKEN: token } : {}),
    ...(tier === 'platform' && appUrl ? { SEMGREP_APP_URL: appUrl } : {}),
    ...(tier === 'platform' && metadata ? {
      SEMGREP_REPO_NAME: metadata.repoName,
      ...(metadata.repoUrl ? { SEMGREP_REPO_URL: metadata.repoUrl } : {}),
      SEMGREP_BRANCH: metadata.branch,
      SEMGREP_COMMIT: metadata.commit,
      ...(metadata.prId ? { SEMGREP_PR_ID: metadata.prId } : {}),
      ...(metadata.jobUrl ? { SEMGREP_JOB_URL: metadata.jobUrl } : {}),
    } : {}),
  };
  const env: NodeJS.ProcessEnv = buildChildEnv(base, tier === 'platform' ? {} : overrides);
  if (tier === 'platform') {
    for (const key of Object.keys(env)) {
      if (key.startsWith('SEMGREP_')) delete env[key];
    }
    for (const key of SEMGREP_CI_DETECTOR_KEYS) delete env[key];
    Object.assign(env, overrides);
  }
  delete env.SEMGREP_RULES;
  return env;
}

export interface PlatformCloneInput {
  root: WorkspaceRepoRoot;
  head: string;
  targets: readonly string[];
  originUrl?: string;
  git: (cwd: string, args: string[]) => Promise<string>;
}

export interface PlatformClone {
  dir: string;
  cleanup: () => Promise<void>;
}

export interface PlatformArtifactInput {
  /** PAN-6772: the issue whose workspace `root` belongs to, so `gh`/`glab` run with its trusted git env. */
  issueId: string;
  root: WorkspaceRepoRoot;
  repoName: string;
  repoUrl: string;
}

export interface PlatformArtifact {
  id: string;
  url?: string;
}

function remoteRepositoryPath(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim();
  if (!trimmed) return null;
  let path: string | null = null;
  try {
    const parsed = new URL(trimmed);
    if (['http:', 'https:', 'ssh:', 'git:'].includes(parsed.protocol)) path = parsed.pathname;
  } catch {
    path = /^(?:[^@/]+@)?[^/:]+:(.+)$/.exec(trimmed)?.[1] ?? null;
  }
  const normalized = path?.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
  return normalized && normalized.includes('/') ? normalized : null;
}

export function semgrepRepositoryName(remoteUrl: string, repoRoot: string): string {
  return remoteRepositoryPath(remoteUrl) ?? basename(resolve(repoRoot));
}

async function defaultResolvePlatformArtifact(input: PlatformArtifactInput): Promise<PlatformArtifact | undefined> {
  const forge = forgeFromRemoteUrl(input.repoUrl);
  if (!forge) return undefined;
  // PAN-6772: `gh`/`glab` run git in the workspace repository, so they get its trusted git dir.
  const env = await workspaceRootGitEnv(input.issueId, input.root);
  const artifact = await getForgeAdapter(forge).discoverArtifact({
    sourceBranch: input.root.sourceBranch,
    cwd: input.root.dir,
    repository: input.repoName,
    env,
  });
  return artifact?.id ? { id: artifact.id, ...(artifact.url ? { url: artifact.url } : {}) } : undefined;
}

function assertContainedPath(parent: string, candidate: string): void {
  const rel = relative(resolve(parent), resolve(candidate));
  if (!rel || rel === '..' || rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(rel)) {
    throw new Error(`refusing unsafe Semgrep scratch path: ${candidate}`);
  }
}

function targetPath(root: string, target: string): string {
  if (!target || isAbsolute(target)) throw new Error(`refusing unsafe Semgrep target: ${target}`);
  const path = resolve(root, target);
  const rel = relative(resolve(root), path);
  if (!rel || rel === '..' || rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(rel)) {
    throw new Error(`refusing unsafe Semgrep target: ${target}`);
  }
  return path;
}

/** Build an independent clone containing the captured commit plus current changed-file contents. */
export async function createSemgrepPlatformClone(input: PlatformCloneInput): Promise<PlatformClone> {
  const scratchRoot = join(getAgentTmpDir(), 'semgrep-platform');
  await mkdir(scratchRoot, { recursive: true, mode: 0o700 });
  const cloneDir = await mkdtemp(join(scratchRoot, 'scan-'));
  assertContainedPath(scratchRoot, cloneDir);
  const cleanup = async () => {
    assertContainedPath(scratchRoot, cloneDir);
    await rm(cloneDir, { recursive: true, force: true });
  };
  try {
    await input.git(scratchRoot, ['clone', '--no-local', '--no-checkout', input.root.dir, cloneDir]);
    await input.git(cloneDir, ['checkout', '--detach', input.head]);
    const originUrl = input.originUrl?.trim()
      ?? await input.git(input.root.dir, ['remote', 'get-url', 'origin']).then((value) => value.trim()).catch(() => '');
    // git-config-write-ok: Overdeck's private scan clone, never mounted by an agent sandbox
    if (originUrl) await input.git(cloneDir, ['remote', 'set-url', 'origin', originUrl]);
    for (const target of input.targets) {
      const source = targetPath(input.root.dir, target);
      const destination = targetPath(cloneDir, target);
      await mkdir(dirname(destination), { recursive: true });
      await cp(source, destination, { recursive: true, force: true });
    }
    return { dir: cloneDir, cleanup };
  } catch (error) {
    await cleanup().catch(() => undefined);
    throw error;
  }
}

function tail(text: string, max = 400): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `…${trimmed.slice(-max)}` : trimmed;
}

function redactScannerText(text: string, token: string | undefined): string {
  if (!token) return text;
  const redacted = redactEnvValues(text, [token]);
  return redacted === text ? text.split(token).join('[REDACTED]') : redacted;
}

/**
 * Run the `sast` gate. Returns null when the gate is off; never throws.
 */
export async function runSastGate(opts: SastRunOptions, deps: SastRunDeps = {}): Promise<QualityGateResult | null> {
  const log = deps.log ?? ((line: string) => console.log(`[${opts.logPrefix}] ${line}`));
  const now = deps.now ?? Date.now;
  let platformContext: SemgrepPlatformContext;
  try {
    platformContext = await (deps.loadPlatformContext ?? loadSemgrepPlatformContext)();
  } catch (err) {
    log(`sast gate not run: could not load config.yaml (${err instanceof Error ? err.message : String(err)})`);
    return null;
  }
  const { semgrep, token, appUrl } = platformContext;
  const decision = resolveSastGateMode(semgrep, opts.projectOverride);
  if (decision.mode === 'off') return null;
  const mode = decision.mode;
  const startedAt = now();
  log(`Running sast gate for ${opts.issueId} (mode ${mode}: ${decision.reason})`);

  const repos: SastRepoRecord[] = [];
  const findings: SastFinding[] = [];
  const suppressions: SastSuppression[] = [];
  try {
    const git = deps.git ?? defaultGit;
    const binary = deps.binaryPath ?? managedSemgrepPath();
    let binaryAvailable: boolean | undefined;
    const runScanner = deps.runScanner ?? ((b, a, o) => runScannerProcess(b, a, o));
    const createPlatformClone = deps.createPlatformClone ?? createSemgrepPlatformClone;
    const resolvePlatformArtifact = deps.resolvePlatformArtifact ?? defaultResolvePlatformArtifact;
    const acquire = deps.acquireAdmission ?? acquireQualityGateAdmission;
    // PAN-6944: wrapper and member roots label their paths by repo key.
    const isPolyrepo = opts.repoRoots.some(isKeyedRoot);

    for (const root of opts.repoRoots) {
      const prefix = isPolyrepo ? `${root.repoKey}/` : '';
      const record: SastRepoRecord = { repoKey: root.repoKey, head: '', status: 'error' };
      repos.push(record);
      let platformClone: PlatformClone | undefined;
      let platformMetadata: PlatformScanMetadata | undefined;
      try {
        record.head = (await git(root.dir, ['rev-parse', 'HEAD'])).trim();
        const base = (await git(root.dir, ['merge-base', targetRefOf(opts.issueId, root.targetBranch), 'HEAD'])).trim();
        const targets = (await git(root.dir, [
          '-c', 'core.quotePath=false', 'diff', '--name-only', '-z', '--diff-filter=AMR', '--no-ext-diff', base, '--',
        ])).split('\0').filter(Boolean);
        const diffFiles = parseUnifiedDiff(await git(root.dir, [
          '-c', 'core.quotePath=false', 'diff', '-U0', '--no-color', '--no-ext-diff', '--no-textconv',
          '--src-prefix=a/', '--dst-prefix=b/', base, '--',
        ]));
        // FR-10: suppression changes come from the diff alone, so they are
        // reported even when the scanner cannot run.
        suppressions.push(...detectSuppressionChanges(diffFiles, semgrep.configs)
          .map((s) => ({ ...s, path: `${prefix}${s.path}` })));

        if (targets.length === 0) {
          record.status = 'no-targets';
          continue;
        }
        if (semgrep.tier === 'platform' && !token) {
          record.note = 'Semgrep Platform token is not configured; configure api_keys.semgrep or SEMGREP_APP_TOKEN';
          continue;
        }
        binaryAvailable ??= await (deps.binaryExists ?? defaultBinaryExists)(binary);
        if (!binaryAvailable) {
          record.note = `Semgrep binary not found at ${binary}; run pan install (or pan doctor) with security.semgrep.enabled: true`;
          continue;
        }

        if (semgrep.tier === 'platform') {
          const originUrl = await git(root.dir, ['remote', 'get-url', 'origin'])
            .then((value) => value.trim())
            .catch(() => '');
          const repoName = semgrepRepositoryName(originUrl, root.dir);
          const artifact = originUrl
            ? await resolvePlatformArtifact({ issueId: opts.issueId, root, repoName, repoUrl: originUrl }).catch(() => undefined)
            : undefined;
          platformMetadata = {
            repoName,
            ...(originUrl ? { repoUrl: originUrl } : {}),
            branch: root.sourceBranch,
            commit: record.head,
            ...(artifact?.id ? { prId: artifact.id } : {}),
            ...(artifact?.url ? { jobUrl: artifact.url } : {}),
          };
          platformClone = await createPlatformClone({ root, head: record.head, targets, originUrl, git });
        }

        opts.onAdmissionPhase?.({ phase: 'queued', gateName: SAST_GATE_NAME, attempt: 1 });
        const admission = await acquire({
          issueId: opts.issueId,
          workspacePath: root.dir,
          gateName: SAST_GATE_NAME,
          attempt: 1,
        });
        let outcome: ScannerOutcome;
        try {
          opts.onAdmissionPhase?.({ phase: 'running', gateName: SAST_GATE_NAME, attempt: 1, admittedAt: admission.admittedAt });
          const argv = semgrep.tier === 'platform'
            ? buildSemgrepCiArgv(targets, base)
            : buildSemgrepArgv(semgrep.configs, targets);
          outcome = await runScanner(binary, argv, {
            cwd: platformClone?.dir ?? root.dir,
            env: sastScannerEnv(semgrep.tier, token, appUrl, deps.scannerBaseEnv, platformMetadata),
            timeoutMs: semgrep.timeout_seconds * 1000,
          });
        } finally {
          await admission.release().catch(() => undefined);
        }

        if (outcome.timedOut) {
          record.note = `Semgrep timed out after ${semgrep.timeout_seconds}s and was killed`;
          continue;
        }
        if (outcome.error) {
          record.note = `Semgrep could not run: ${redactScannerText(outcome.error, token)}`;
          continue;
        }
        if (semgrep.tier === 'platform' && outcome.exitCode === 13) {
          record.note = 'Semgrep Platform token is invalid; configure api_keys.semgrep or SEMGREP_APP_TOKEN';
          continue;
        }
        const exit = classifySemgrepExit(outcome.exitCode);
        const parsed = exit === 'error' ? null : parseSemgrepJsonReport(outcome.stdout);
        if (!parsed) {
          const detail = tail(redactScannerText(outcome.stderr, token)) || tail(redactScannerText(outcome.stdout, token));
          record.note = exit === 'error'
            ? `Semgrep exited ${outcome.exitCode} (scanner error or registry unreachable)${detail ? `: ${detail}` : ''}`
            : 'Semgrep output was not a JSON report';
          continue;
        }
        if (semgrep.tier === 'platform' && parsed.errors.length > 0) {
          const detail = tail(redactScannerText(JSON.stringify(parsed.errors), token));
          record.note = `Semgrep Platform scan reported scanner errors${detail ? `: ${detail}` : ''}`;
          continue;
        }
        record.status = 'scanned';
        const counted = filterFindingsToAddedLines(
          parsed.findings.filter((f) => severityMeetsThreshold(f.severity, semgrep.severity)),
          diffFiles,
        );
        findings.push(...counted.map((f) => ({ ...f, path: `${prefix}${f.path}` })));
      } catch (err) {
        record.status = 'error';
        record.note = `sast gate error: ${redactScannerText(err instanceof Error ? err.message : String(err), token)}`;
      } finally {
        if (platformClone) {
          await platformClone.cleanup().catch((err) => {
            const detail = redactScannerText(err instanceof Error ? err.message : String(err), token);
            record.note = `${record.note ? `${record.note}; ` : ''}could not remove Semgrep scratch clone: ${detail}`;
          });
        }
      }
    }
  } catch (err) {
    repos.push({ repoKey: '*', head: '', status: 'error', note: `sast gate error: ${redactScannerText(err instanceof Error ? err.message : String(err), token)}` });
  }

  let result: QualityGateResult;
  try {
    result = decideSastGate({
      tier: semgrep.tier,
      mode,
      severity: semgrep.severity,
      configs: semgrep.configs,
      findings,
      suppressions,
      repos,
      durationMs: now() - startedAt,
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { name: SAST_GATE_NAME, passed: true, required: false, skipped: true, output: reason, durationMs: 0, error: `Semgrep did not complete: ${reason}` };
  }
  const record: SastLatestRecord = {
    version: 1,
    ranAt: new Date(startedAt).toISOString(),
    tier: semgrep.tier,
    mode,
    severity: semgrep.severity,
    configs: [...semgrep.configs],
    skipped: result.skipped === true,
    repos,
    findings,
    suppressions,
  };
  try {
    await (deps.writeRecord ?? defaultWriteRecord)(join(opts.workspacePath, SAST_LATEST_RELATIVE_PATH), record);
  } catch (err) {
    log(`Could not write ${SAST_LATEST_RELATIVE_PATH}: ${err instanceof Error ? err.message : String(err)}`);
  }
  log(result.skipped
    ? `sast gate SKIPPED for ${opts.issueId}: ${result.error}`
    : `sast gate for ${opts.issueId}: ${findings.length} finding(s), ${suppressions.length} suppression change(s), mode ${mode}`);
  return result;
}
