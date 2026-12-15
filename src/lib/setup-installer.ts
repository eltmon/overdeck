/**
 * The setup install jobs (PAN-6557): Overdeck installs what the Home "Get set up" card names.
 *
 * One **job** at a time per **target** runs in the background of the dashboard server, and the card
 * polls `report()`. A target the dashboard cannot install on this machine has a **block**: the card
 * then shows the command and the reason. State lives in memory only; after a restart the
 * prerequisite checks say what is installed.
 *
 * - `herdr` uses the `pan sync` policy. It can update an existing binary only when the default
 *   home's session server is confirmed stopped.
 * - `tmux` and `gh` come from Homebrew, the one supported package manager that needs no
 *   administrator password. Their jobs run one after the other.
 * - `socat` is the managed build agent isolation uses on Linux (PAN-6073).
 *
 * Nothing here runs `sudo`. A job starts from the card (`button`) or when the dashboard starts
 * without Herdr (`boot`, only when `herdrAutoInstallAllowed`).
 */
import { isPeerDashboardProcess } from './boot-gates.js';
import { ensureHerdr, isHerdrSetupSkipped } from './herdr-setup/ensure.js';
import { ensureSocatInstalled, formatSocatInstallOutcome } from './isolation-prereqs/socat.js';
import { findExecutableOnPath } from './pan-cli-shim.js';
import { runPiped, setupOutputTracker } from './piped-run.js';
import { DEFAULT_HERDR_SESSION_NAME } from './terminal-backends/select.js';

export const SETUP_INSTALL_TARGETS = ['herdr', 'tmux', 'gh', 'socat'] as const;
export type SetupInstallTarget = (typeof SETUP_INSTALL_TARGETS)[number];
export type SetupInstallTrigger = 'button' | 'boot';
/** Why Overdeck cannot install a target on this machine. */
export type SetupInstallBlock = 'needs-homebrew' | 'needs-admin' | 'unsupported-platform';
export type SetupInstallJob =
  | { state: 'idle' }
  | { state: 'running'; trigger: SetupInstallTrigger; startedAt: string; detail: string | null }
  | { state: 'succeeded'; trigger: SetupInstallTrigger; startedAt: string; finishedAt: string }
  | { state: 'failed'; trigger: SetupInstallTrigger; startedAt: string; finishedAt: string; message: string };
export interface SetupInstallStatus {
  block: SetupInstallBlock | null;
  job: SetupInstallJob;
}
export type SetupInstallsReport = { targets: Record<SetupInstallTarget, SetupInstallStatus> };

export interface SetupInstallerDeps {
  readonly platform: NodeJS.Platform;
  readonly uid: number | undefined;
  readonly brewPath: () => string | null;
  /** Resolves when the target is installed and usable; throws an Error whose message the card shows. */
  readonly run: Record<SetupInstallTarget, (onLine: (line: string) => void) => Promise<void>>;
  readonly onSettled: (target: SetupInstallTarget) => void;
  readonly now: () => number;
  readonly warn: (message: string, error?: unknown) => void;
}

export interface SetupInstaller {
  readonly report: () => SetupInstallsReport;
  /** Starts a job unless one runs for the target or the target is blocked; answers the status after the call. */
  readonly start: (target: SetupInstallTarget, trigger: SetupInstallTrigger) => SetupInstallStatus;
}

const BREW_TIMEOUT_MS = 15 * 60_000;
const BREW_TIMEOUT_LINE = 'The install took longer than 15 minutes, so Overdeck stopped it.';
const BREW_WAITING = 'Waiting for another Homebrew install to finish';
const MAX_DETAIL_LENGTH = 200;

type BrewTarget = Extract<SetupInstallTarget, 'tmux' | 'gh'>;
const isBrewTarget = (target: SetupInstallTarget): target is BrewTarget => target === 'tmux' || target === 'gh';

export function createSetupInstaller(deps: SetupInstallerDeps): SetupInstaller {
  const jobs: Record<SetupInstallTarget, SetupInstallJob> = {
    herdr: { state: 'idle' },
    tmux: { state: 'idle' },
    gh: { state: 'idle' },
    socat: { state: 'idle' },
  };
  let brewQueue: Promise<void> = Promise.resolve();

  const blockOf = (target: SetupInstallTarget): SetupInstallBlock | null => {
    const { platform } = deps;
    if (target === 'socat') return platform === 'linux' ? null : 'unsupported-platform';
    if (platform !== 'darwin' && platform !== 'linux') return 'unsupported-platform';
    if (target === 'herdr') return null;
    // Homebrew refuses to run as root.
    if (deps.uid !== 0 && deps.brewPath() !== null) return null;
    return platform === 'darwin' ? 'needs-homebrew' : 'needs-admin';
  };

  const status = (target: SetupInstallTarget): SetupInstallStatus => ({ block: blockOf(target), job: jobs[target] });

  const setDetail = (target: SetupInstallTarget, detail: string | null) => {
    const job = jobs[target];
    if (job.state === 'running') jobs[target] = { ...job, detail };
  };

  const runJob = async (target: SetupInstallTarget, trigger: SetupInstallTrigger, startedAt: string): Promise<void> => {
    setDetail(target, null);
    const output = setupOutputTracker();
    let failure: string | null = null;
    try {
      await deps.run[target]((line) => {
        const text = output.line(line);
        if (text !== null) setDetail(target, text.slice(0, MAX_DETAIL_LENGTH));
      });
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    const finishedAt = new Date(deps.now()).toISOString();
    jobs[target] =
      failure === null
        ? { state: 'succeeded', trigger, startedAt, finishedAt }
        : { state: 'failed', trigger, startedAt, finishedAt, message: failure };
    try {
      deps.onSettled(target);
    } catch (error) {
      deps.warn(`[setup] Could not refresh the checks after the ${target} install`, error);
    }
  };

  return {
    report: () => ({
      targets: { herdr: status('herdr'), tmux: status('tmux'), gh: status('gh'), socat: status('socat') },
    }),
    start: (target, trigger) => {
      const before = status(target);
      if (before.block !== null || before.job.state === 'running') return before;
      const startedAt = new Date(deps.now()).toISOString();
      const brew = isBrewTarget(target);
      const waiting = brew && (jobs.tmux.state === 'running' || jobs.gh.state === 'running');
      jobs[target] = { state: 'running', trigger, startedAt, detail: waiting ? BREW_WAITING : null };
      if (brew) brewQueue = brewQueue.then(() => runJob(target, trigger, startedAt));
      else void runJob(target, trigger, startedAt);
      return { block: null, job: jobs[target] };
    },
  };
}

async function installHerdr(): Promise<void> {
  const report = await ensureHerdr({ mode: 'sync' });
  if (isHerdrSetupSkipped(report)) throw new Error(report.skipped);
  for (const warning of report.warnings) console.warn(`[setup] ${warning}`);
  if (report.server.running) return;
  const message = [report.server.reason, report.server.hint].filter(Boolean).join(' ');
  throw new Error(message || 'The Herdr session server did not start.');
}

async function installWithBrew(target: BrewTarget, onLine: (line: string) => void): Promise<void> {
  const brew = findExecutableOnPath('brew', process.env.PATH);
  if (brew === null) throw new Error('Homebrew is not available.');
  const output = setupOutputTracker();
  const code = await runPiped(brew, ['install', target], {
    onLine: (line) => {
      output.line(line);
      onLine(line);
    },
    timeoutMs: BREW_TIMEOUT_MS,
    timeoutLine: BREW_TIMEOUT_LINE,
    env: { ...process.env, NONINTERACTIVE: '1', HOMEBREW_NO_ENV_HINTS: '1' },
  });
  if (code !== 0) throw new Error(output.failure() || `brew install ${target} exited ${code}`);
  if (findExecutableOnPath(target, process.env.PATH) === null) {
    throw new Error(`Homebrew finished, but ${target} is not on the dashboard's PATH.`);
  }
}

async function installSocat(): Promise<void> {
  const outcome = await ensureSocatInstalled();
  if (outcome.status === 'installed' || outcome.status === 'replaced' || outcome.status === 'present') return;
  throw new Error(formatSocatInstallOutcome(outcome)?.text ?? 'socat could not be installed.');
}

/** The real installs. */
export function defaultSetupInstallRunners(): SetupInstallerDeps['run'] {
  return {
    herdr: installHerdr,
    tmux: (onLine) => installWithBrew('tmux', onLine),
    gh: (onLine) => installWithBrew('gh', onLine),
    socat: installSocat,
  };
}

/**
 * FR-7: whether a dashboard that starts without Herdr may install it unasked. Only the default
 * home's own dashboard may: a test home, a workspace container, a peer dashboard or CI must never
 * install a binary on the host.
 */
export function herdrAutoInstallAllowed(input: {
  session: string;
  uid: number | undefined;
  env: NodeJS.ProcessEnv;
}): boolean {
  const { session, uid, env } = input;
  return session === DEFAULT_HERDR_SESSION_NAME && uid !== 0 && !env.CI && !env.VITEST && !isPeerDashboardProcess(env);
}
