/**
 * The setup install jobs (PAN-6557): Overdeck installs what a conversation or an agent needs.
 *
 * One **job** at a time per **target** runs in the background of the dashboard server, and the pages
 * poll `report()`. A target Overdeck has no build for has a **block**. State lives in memory only;
 * after a restart the prerequisite checks say what is installed.
 *
 * - `tools` gets every tool of the first start in one job: Node.js, Git and tmux (PAN-8103).
 * - `herdr` uses the `pan sync` policy. It can update an existing binary only when the default
 *   home's session server is confirmed stopped.
 * - `tmux` and `gh` are managed tools (`managed-tools/install.ts`).
 * - `socat` is the managed build agent isolation uses on Linux (PAN-6073).
 * - `claude`, `codex`, `pi` and `opencode` come from npm, only when the user presses the button
 *   (`coding-agent-install.ts`).
 * - `agy` is Google's program for a Google account, from Google's own release (`antigravity-install.ts`).
 * - `ollama` is a managed tool too, and `ollama-model` downloads the models that the settings name (PAN-8471). Both
 *   start only from a button, because they are large.
 *
 * On Windows (PAN-8131) the first start gets Node.js, Git and Herdr, and Herdr waits for Git, because its
 * server needs Git Bash. `gh`, Claude Code, Codex (PAN-8322), Antigravity and Ollama work there too; the other targets
 * have no build.
 *
 * Nothing here runs `sudo`, Homebrew or `curl`. A job starts from a button (`button`) or when the
 * dashboard starts (`boot`, only when `automaticInstallAllowed`). Without a network a job waits and
 * tries again by itself; every other failure ends it, and the page offers Try again.
 */
import { isPeerDashboardProcess } from './boot-gates.js';
import { installAntigravity } from './antigravity-install.js';
import { CODING_AGENT_PACKAGES, installCodingAgent, installedHarnessProgram, type InstallableCodingAgent } from './coding-agent-install.js';
import { ensureHerdr, isHerdrSetupSkipped } from './herdr-setup/ensure.js';
import { installHerdrBinary } from './herdr-setup/binary.js';
import { ensureSocatInstalled } from './isolation-prereqs/socat.js';
import { downloadSizeText } from './managed-tools/download.js';
import { ensureManagedTool, managedToolUsable, planManagedTools, repairToolLinks, type InstallableTool, type ManagedToolDeps, type OwnToolLookups } from './managed-tools/install.js';
import { MANAGED_TOOLS, managedToolAsset } from './managed-tools/pins.js';
import { isConnectionFailure } from './network/failure.js';
import { downloadOllamaModels } from './ollama-setup.js';
import { setupOutputTracker } from './piped-run.js';
import { DEFAULT_HERDR_SESSION_NAME, probeHerdrAvailability } from './terminal-backends/select.js';
import { isTrialProcess } from './trial/identity.js';

export const SETUP_INSTALL_TARGETS = ['tools', 'herdr', 'tmux', 'gh', 'socat', 'claude', 'codex', 'pi', 'opencode', 'agy', 'ollama', 'ollama-model'] as const;
export type SetupInstallTarget = (typeof SETUP_INSTALL_TARGETS)[number];
export type SetupInstallTrigger = 'button' | 'boot';
/** Why Overdeck cannot install a target on this machine. */
export type SetupInstallBlock = 'unsupported-platform';
/** What a job still has to download. */
export interface SetupInstallMissing {
  names: string[];
  bytes: number;
}
interface SetupInstallAttempt {
  trigger: SetupInstallTrigger;
  startedAt: string;
}
export type SetupInstallJob =
  | { state: 'idle' }
  /** `missing` is null until it is known, and when nothing has to be downloaded. */
  | (SetupInstallAttempt & { state: 'running'; detail: string | null; missing: SetupInstallMissing | null })
  /** `low-data`: the network is back, but it is metered, and nobody pressed a button. */
  | (SetupInstallAttempt & { state: 'waiting'; reason: 'offline' | 'low-data'; retryAt: string; missing: SetupInstallMissing | null })
  | (SetupInstallAttempt & { state: 'succeeded'; finishedAt: string })
  | (SetupInstallAttempt & { state: 'failed'; finishedAt: string; message: string });
export interface SetupInstallStatus {
  block: SetupInstallBlock | null;
  job: SetupInstallJob;
}
export interface SetupInstallsReport {
  /** The dashboard has not decided yet what it installs by itself, so a page asks again. */
  starting: boolean;
  targets: Record<SetupInstallTarget, SetupInstallStatus>;
}

export interface SetupInstallerDeps {
  readonly platform: NodeJS.Platform;
  /** Resolves when the target is installed and usable; throws an Error whose message the card shows. */
  /** `lookups` is one map for `run` and both `missing` calls of a try, and a new one for the next try. */
  readonly run: Record<SetupInstallTarget, (onLine: (line: string) => void, lookups: OwnToolLookups) => Promise<void>>;
  readonly missing: (target: SetupInstallTarget, lookups: OwnToolLookups) => Promise<SetupInstallMissing | null>;
  /** A metered link: a job nobody asked for does not try again on it. */
  readonly isLowData: () => boolean;
  /** An attempt ended, also one that will be tried again. */
  readonly onSettled: (target: SetupInstallTarget) => void;
  readonly now: () => number;
  readonly warn: (message: string, error?: unknown) => void;
}

export interface SetupInstaller {
  readonly report: () => SetupInstallsReport;
  /**
   * Starts a job unless one runs for the target or the target is blocked; a waiting job tries again
   * now. Answers the status after the call.
   */
  readonly start: (target: SetupInstallTarget, trigger: SetupInstallTrigger) => SetupInstallStatus;
  /** Resolves when the target has no running or waiting job. */
  readonly settled: (target: SetupInstallTarget) => Promise<void>;
  /** The dashboard start has started every job it starts by itself. */
  readonly startDecided: () => void;
}

/** After the last one, every try waits that long again. */
const RETRY_DELAYS_MS = [15_000, 30_000, 60_000, 5 * 60_000];
const MAX_DETAIL_LENGTH = 200;

const record = <T>(value: () => T): Record<SetupInstallTarget, T> =>
  Object.fromEntries(SETUP_INSTALL_TARGETS.map((target) => [target, value()])) as Record<SetupInstallTarget, T>;

export function createSetupInstaller(deps: SetupInstallerDeps): SetupInstaller {
  const jobs = record<SetupInstallJob>(() => ({ state: 'idle' }));
  const timers = record<ReturnType<typeof setTimeout> | undefined>(() => undefined);
  const waiters = record<(() => void)[]>(() => []);
  let starting = true;

  const isSupported = (target: SetupInstallTarget): boolean => {
    // Pi and OpenCode: Overdeck finds no .exe of theirs that it could start (PAN-8132).
    if (deps.platform === 'win32') return ['tools', 'herdr', 'gh', 'claude', 'codex', 'agy', 'ollama', 'ollama-model'].includes(target);
    return deps.platform === 'linux' || (deps.platform === 'darwin' && target !== 'socat');
  };
  const blockOf = (target: SetupInstallTarget): SetupInstallBlock | null => (isSupported(target) ? null : 'unsupported-platform');

  const status = (target: SetupInstallTarget): SetupInstallStatus => ({ block: blockOf(target), job: jobs[target] });

  const isoAt = (time: number): string => new Date(time).toISOString();

  const updateRunning = (target: SetupInstallTarget, change: { detail: string } | { missing: SetupInstallMissing | null }) => {
    const job = jobs[target];
    if (job.state === 'running') jobs[target] = { ...job, ...change };
  };

  const readMissing = (target: SetupInstallTarget, lookups: OwnToolLookups): Promise<SetupInstallMissing | null> =>
    deps.missing(target, lookups).catch((error: unknown) => {
      deps.warn(`[setup] Could not find out what ${target} still needs`, error);
      return null;
    });

  const attemptEnded = (target: SetupInstallTarget): void => {
    try {
      deps.onSettled(target);
    } catch (error) {
      deps.warn(`[setup] Could not refresh the checks after the ${target} install`, error);
    }
  };

  const wait = (
    target: SetupInstallTarget,
    attempt: SetupInstallAttempt,
    tries: number,
    reason: 'offline' | 'low-data',
    missing: SetupInstallMissing | null,
  ): void => {
    const delay = RETRY_DELAYS_MS[Math.min(tries, RETRY_DELAYS_MS.length - 1)]!;
    jobs[target] = { state: 'waiting', ...attempt, reason, retryAt: isoAt(deps.now() + delay), missing };
    timers[target] = setTimeout(() => {
      if (attempt.trigger === 'boot' && deps.isLowData()) wait(target, attempt, tries, 'low-data', missing);
      else run(target, attempt.trigger, tries + 1);
    }, delay);
    timers[target]?.unref?.();
  };

  const runJob = async (target: SetupInstallTarget, attempt: SetupInstallAttempt, tries: number): Promise<void> => {
    // One try looks for the user's own tools once; the user may install one before the next try.
    const lookups: OwnToolLookups = new Map();
    updateRunning(target, { missing: await readMissing(target, lookups) });
    const output = setupOutputTracker();
    try {
      await deps.run[target]((line) => {
        const text = output.line(line);
        if (text !== null) updateRunning(target, { detail: text.slice(0, MAX_DETAIL_LENGTH) });
      }, lookups);
      jobs[target] = { state: 'succeeded', ...attempt, finishedAt: isoAt(deps.now()) };
    } catch (error) {
      if (isConnectionFailure(error)) {
        wait(target, attempt, tries, 'offline', await readMissing(target, lookups));
        attemptEnded(target);
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      jobs[target] = { state: 'failed', ...attempt, finishedAt: isoAt(deps.now()), message };
    }
    attemptEnded(target);
    for (const resolve of waiters[target].splice(0)) resolve();
  };

  const run = (target: SetupInstallTarget, trigger: SetupInstallTrigger, tries: number): void => {
    const attempt = { trigger, startedAt: isoAt(deps.now()) };
    jobs[target] = { state: 'running', ...attempt, detail: null, missing: null };
    void runJob(target, attempt, tries);
  };

  return {
    report: () => ({
      starting,
      targets: Object.fromEntries(SETUP_INSTALL_TARGETS.map((target) => [target, status(target)])) as SetupInstallsReport['targets'],
    }),
    start: (target, trigger) => {
      const before = status(target);
      if (before.block !== null || before.job.state === 'running') return before;
      clearTimeout(timers[target]);
      run(target, trigger, 0);
      return status(target);
    },
    settled: (target) =>
      jobs[target].state === 'running' || jobs[target].state === 'waiting'
        ? new Promise((resolve) => waiters[target].push(resolve))
        : Promise.resolve(),
    startDecided: () => {
      starting = false;
    },
  };
}

async function installHerdr(managed: ManagedToolDeps): Promise<void> {
  // Joins the running install of `tools`. Without Git Bash no Herdr server starts.
  if (platformOf(managed) === 'win32') await installManaged(['git'], managed);
  // The report holds only text, and `isConnectionFailure` needs the error itself.
  let downloadError: unknown;
  const installBinary = () => installHerdrBinary().catch((error: unknown) => {
    downloadError = error;
    throw error;
  });
  const report = await ensureHerdr({ mode: 'sync', deps: { installBinary } });
  if (isHerdrSetupSkipped(report)) throw new Error(report.skipped);
  for (const warning of report.warnings) console.warn(`[setup] ${warning}`);
  if (report.server.running) return;
  const { pageMessage, reason } = report.server;
  throw new Error(pageMessage ?? reason ?? 'The Herdr session server did not start.', { cause: downloadError });
}

/** The tools every conversation needs, whatever the coding agent. */
const FIRST_START_TOOLS: readonly InstallableTool[] = ['node', 'git', 'tmux'];
const WINDOWS_FIRST_START_TOOLS: readonly InstallableTool[] = ['node', 'git'];
const platformOf = (managed: ManagedToolDeps): NodeJS.Platform => managed.platform ?? process.platform;
const firstStartTools = (managed: ManagedToolDeps): readonly InstallableTool[] =>
  (platformOf(managed) === 'win32' ? WINDOWS_FIRST_START_TOOLS : FIRST_START_TOOLS);
/** Got with a button or a feature. A start only checks whether the user has their own by now. */
const LATER_TOOLS: readonly InstallableTool[] = ['gh', 'glab', 'mkcert', 'ttyd', 'ollama'];

/** The job of every start. */
async function installFirstStartTools(deps: ManagedToolDeps): Promise<void> {
  await repairToolLinks(LATER_TOOLS, deps).catch((error: unknown) => console.warn('[setup] Could not check the links in tools/bin:', error));
  await installManaged(firstStartTools(deps), deps);
}

/** Gets all of them, also when one fails; then names what failed. */
async function installManaged(tools: readonly InstallableTool[], deps: ManagedToolDeps): Promise<void> {
  const failed = (await Promise.all(tools.map((tool) => ensureManagedTool(tool, deps)))).filter((result) => !managedToolUsable(result));
  if (failed.length === 0) return;
  const offline = failed.find((result) => result.status === 'failed' && isConnectionFailure(result.error));
  if (offline?.status === 'failed') throw offline.error;
  throw new Error(failed.map(({ message }) => message).join(' '));
}

async function installSocat(): Promise<void> {
  const outcome = await ensureSocatInstalled();
  if (outcome.status === 'installed' || outcome.status === 'replaced' || outcome.status === 'present') return;
  // Not `outcome.fix`: it names a `pan` command, and the page has a button.
  throw new Error(outcome.message || 'socat could not be installed.');
}

type SetupInstallRunners = Record<SetupInstallTarget, (onLine: (line: string) => void, lookups?: OwnToolLookups) => Promise<void>>;

/** The real installs. */
export function defaultSetupInstallRunners(managed: ManagedToolDeps = {}): SetupInstallRunners {
  const of = (lookups: OwnToolLookups | undefined): ManagedToolDeps => ({ ...managed, lookups });
  return {
    tools: (_, lookups) => installFirstStartTools(of(lookups)),
    herdr: (_, lookups) => installHerdr(of(lookups)),
    tmux: (_, lookups) => installManaged(['tmux'], of(lookups)),
    gh: (_, lookups) => installManaged(['gh'], of(lookups)),
    socat: installSocat,
    claude: (onLine) => installCodingAgent('claude', onLine),
    codex: (onLine) => installCodingAgent('codex', onLine),
    pi: (onLine) => installCodingAgent('pi', onLine),
    opencode: (onLine) => installCodingAgent('opencode', onLine),
    agy: async (onLine) => void await installAntigravity(onLine),
    ollama: (onLine, lookups) => installManaged(['ollama'], {
      ...of(lookups),
      onProgress: (received, total) => onLine(`${downloadSizeText(received)} of ${downloadSizeText(total)}`),
    }),
    'ollama-model': downloadOllamaModels,
  };
}

const isCodingAgent = (target: SetupInstallTarget): target is InstallableCodingAgent => target in CODING_AGENT_PACKAGES;

/** What the real installs would download now; null when nothing, or when the size is not known before. */
export async function setupInstallMissing(target: SetupInstallTarget, managed: ManagedToolDeps = {}): Promise<SetupInstallMissing | null> {
  if (target === 'socat' || target === 'ollama-model' || isCodingAgent(target)) return null;
  if (target === 'herdr') {
    const asset = managedToolAsset(MANAGED_TOOLS.herdr, managed.platform, managed.arch);
    if (!asset || (await probeHerdrAvailability()).binary !== null) return null;
    return { names: [MANAGED_TOOLS.herdr.label], bytes: asset.bytes };
  }
  if (target === 'agy') {
    const asset = managedToolAsset(MANAGED_TOOLS.agy, managed.platform, managed.arch);
    if (!asset || await installedHarnessProgram('antigravity') !== null) return null;
    return { names: [MANAGED_TOOLS.agy.label], bytes: asset.bytes };
  }
  const { missing, bytes } = await planManagedTools(target === 'tools' ? firstStartTools(managed) : [target], managed);
  return missing.length === 0 ? null : { names: missing.map((tool) => MANAGED_TOOLS[tool].label), bytes };
}

/**
 * Whether a dashboard that starts may install tools unasked (PAN-6557 FR-7, PAN-8103 D-8). Only the
 * default home's own dashboard may, and a trial of the first day, which installs into its own folder
 * (PAN-8467): a test home, a workspace container, a peer dashboard or CI must never install a binary on
 * the host.
 */
export function automaticInstallAllowed(input: {
  session: string;
  uid: number | undefined;
  env: NodeJS.ProcessEnv;
}): boolean {
  const { session, uid, env } = input;
  const isDefaultHome = session === DEFAULT_HERDR_SESSION_NAME && !isPeerDashboardProcess(env);
  return (isDefaultHome || isTrialProcess(env)) && uid !== 0 && !env.CI && !env.VITEST;
}
