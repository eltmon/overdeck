/**
 * PAN-8132 D-8: why a stopped conversation cannot resume now.
 *
 * After a restart of the computer, Herdr starts again beside Overdeck, so a resume waits for it. The
 * first start of a conversation is not here: it waits in `kept-start-driver.ts` (PAN-8169).
 *
 * 1. `tools`: Herdr cannot serve, on Windows there is no Git Bash, or the hooks of Claude Code have no
 *    Node.js, while Overdeck still gets them.
 *    Where it installs nothing by itself (a second home, a workspace container, CI) a wait would
 *    never end, so there this is no blocker.
 * 2. `coding-agent`: the program is missing, and Overdeck has an install button for it here.
 *
 * A missing sign-in does not stop a resume: Claude Code then says so in the conversation itself.
 */
import { jsonResponse } from '../../dashboard/server/http-helpers.js';
import { sharedSetupInstaller } from '../../dashboard/server/services/setup-installs.js';
import { CODING_AGENT_PACKAGES, type InstallableCodingAgent } from '../coding-agent-install.js';
import { CODING_AGENT_SETUP } from '../coding-agent-readiness.js';
import { resolveHarnessBinary } from '../harness-binary.js';
import { resolveHookNode } from '../hook-node.js';
import type { RuntimeName } from '../runtimes/types.js';
import { automaticInstallAllowed, type SetupInstallsReport } from '../setup-installer.js';
import { herdrSessionName, hostTerminalBackendName, probeHerdrAvailability } from '../terminal-backends/select.js';
import { findGitBash } from '../windows/git-bash.js';

export interface SetupBlocker {
  blocker: 'tools' | 'coding-agent';
  /** The coding agent the person has to install; null for `tools`. */
  agent: InstallableCodingAgent | null;
}

export interface SetupBlockerDeps {
  platform: NodeJS.Platform;
  backend: () => Promise<string>;
  herdrAvailable: () => Promise<boolean>;
  gitBash: () => Promise<string | null>;
  hookNode: () => string | null;
  installsByItself: () => boolean;
  installs: () => Pick<SetupInstallsReport, 'targets'>;
  program: (harness: RuntimeName) => Promise<string | null>;
}

const defaultDeps: SetupBlockerDeps = {
  platform: process.platform,
  backend: hostTerminalBackendName,
  herdrAvailable: async () => (await probeHerdrAvailability()).available,
  gitBash: () => findGitBash(),
  hookNode: () => resolveHookNode(),
  installsByItself: () => automaticInstallAllowed({ session: herdrSessionName(), uid: process.getuid?.(), env: process.env }),
  installs: () => sharedSetupInstaller().report(),
  program: (harness) => resolveHarnessBinary(harness),
};

const runsClaudeCode = (harness: RuntimeName): boolean => installableAgent(harness) === 'claude';

async function toolsMissing(harness: RuntimeName, deps: SetupBlockerDeps): Promise<boolean> {
  if (await deps.backend() === 'herdr' && !await deps.herdrAvailable()) return true;
  if (deps.platform === 'win32' && await deps.gitBash() === null) return true;
  return runsClaudeCode(harness) && deps.hookNode() === null;
}

function installableAgent(harness: RuntimeName): InstallableCodingAgent | null {
  const id = CODING_AGENT_SETUP.find((setup) => setup.harness === harness)?.prerequisiteId;
  return id !== undefined && Object.hasOwn(CODING_AGENT_PACKAGES, id) ? id as InstallableCodingAgent : null;
}

export async function findSetupBlocker(harness: RuntimeName, overrides: Partial<SetupBlockerDeps> = {}): Promise<SetupBlocker | null> {
  const deps = { ...defaultDeps, ...overrides };
  const { targets } = deps.installs();
  if (!targets.tools.block && !targets.herdr.block && deps.installsByItself() && await toolsMissing(harness, deps)) {
    return { blocker: 'tools', agent: null };
  }

  const agent = installableAgent(harness);
  // npm first puts a text file at `claude.exe` and replaces it at the end, so a program found before that is none.
  if (agent && targets[agent].job.state === 'running') return { blocker: 'coding-agent', agent };
  return agent && !targets[agent].block && !await deps.program(harness) ? { blocker: 'coding-agent', agent } : null;
}

/** A resume waits this long for Herdr. */
const RESUME_WAIT_MS = 60_000;
const LOOK_AGAIN_MS = 3_000;

function refusalText({ agent }: SetupBlocker): string {
  if (!agent) return 'Overdeck is still setting up. Try again when that is done.';
  const label = CODING_AGENT_SETUP.find((setup) => setup.prerequisiteId === agent)?.label ?? 'The coding agent';
  return `${label} is not installed yet. Install it on Home, then resume the conversation.`;
}

/** The 409 of a resume that cannot work now, or null. A check that breaks is no blocker: the resume then names the fault. */
export async function setupRefusal(harness: RuntimeName, find: typeof findSetupBlocker = findSetupBlocker): Promise<ReturnType<typeof jsonResponse> | null> {
  const until = Date.now() + RESUME_WAIT_MS;
  for (;;) {
    const blocker = await find(harness).catch((error: unknown) => {
      console.warn('[resume] could not check the setup; resuming anyway:', error instanceof Error ? error.message : error);
      return null;
    });
    if (!blocker) return null;
    if (blocker.blocker !== 'tools' || Date.now() >= until) return jsonResponse({ error: refusalText(blocker), code: 'setup-needed' }, { status: 409 });
    await new Promise((resolve) => setTimeout(resolve, LOOK_AGAIN_MS));
  }
}
