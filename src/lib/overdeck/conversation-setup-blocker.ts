/**
 * PAN-8132 D-7: what stands between a conversation and its start, and will go away by itself or with
 * one click. Everything else that stops a start is a failure and stays a spawn error.
 *
 * 1. `tools`: Herdr cannot serve, on Windows there is no Git Bash, or the hooks of Claude Code have no
 *    Node.js, while Overdeck still gets them.
 *    Where it installs nothing by itself (a second home, a workspace container, CI) a wait would
 *    never end, so there this is no blocker.
 * 2. `coding-agent`: the program is missing, and Overdeck has an install button for it here.
 * 3. `sign-in`: Claude Code with an Anthropic model has no sign-in. The credentials file alone would
 *    miss gateway tokens and Bedrock, so Claude Code itself is asked before anybody waits.
 */
import { execFile } from 'node:child_process';

import { sharedSetupInstaller } from '../../dashboard/server/services/setup-installs.js';
import { CODING_AGENT_PACKAGES, type InstallableCodingAgent } from '../coding-agent-install.js';
import { CODING_AGENT_SETUP } from '../coding-agent-readiness.js';
import { checkClaudeLogin } from '../first-run-checks.js';
import { resolveHarnessBinary } from '../harness-binary.js';
import { resolveHookNode } from '../hook-node.js';
import { getProviderForModel } from '../providers.js';
import type { RuntimeName } from '../runtimes/types.js';
import { automaticInstallAllowed, type SetupInstallsReport } from '../setup-installer.js';
import { herdrSessionName, hostTerminalBackendName, probeHerdrAvailability } from '../terminal-backends/select.js';
import { claudeProgramEnv, findGitBash } from '../windows/git-bash.js';
import type { SetupBlocker } from './conversation-setup-store.js';

const STATUS_TIMEOUT_MS = 10_000;

export interface SetupBlockerDeps {
  platform: NodeJS.Platform;
  backend: () => Promise<string>;
  herdrAvailable: () => Promise<boolean>;
  gitBash: () => Promise<string | null>;
  hookNode: () => string | null;
  installsByItself: () => boolean;
  installs: () => Pick<SetupInstallsReport, 'targets'>;
  program: (harness: RuntimeName) => Promise<string | null>;
  claudeLogin: () => Promise<{ ok: boolean }>;
  /** What `claude auth status` prints. Rejects when it does not end in time. */
  claudeStatus: (program: string) => Promise<string>;
}

/** Claude Code ends with 1 when nobody is signed in and prints its answer all the same. */
async function readClaudeStatus(program: string): Promise<string> {
  const env = { ...process.env, ...await claudeProgramEnv() };
  return new Promise((resolve, reject) => {
    execFile(program, ['auth', 'status'], { env, timeout: STATUS_TIMEOUT_MS, windowsHide: true }, (error, stdout) => {
      if (error && (error.killed || !stdout)) reject(error);
      else resolve(stdout);
    });
  });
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
  claudeLogin: () => checkClaudeLogin({ force: true }),
  claudeStatus: readClaudeStatus,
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

/** Only a clear no counts. Anything else starts the conversation, which then says itself what is wrong. */
async function claudeSaysNo(program: string, deps: SetupBlockerDeps): Promise<boolean> {
  let output: string;
  try {
    output = await deps.claudeStatus(program);
  } catch (error) {
    console.warn('[setup-wait] Claude Code did not say whether it is signed in; starting anyway:', error instanceof Error ? error.message : error);
    return false;
  }
  const answer = /"loggedIn"\s*:\s*(true|false)/.exec(output)?.[1];
  if (!answer) console.warn('[setup-wait] Could not read the sign-in status of Claude Code; starting anyway.');
  return answer === 'false';
}

export async function findSetupBlocker(
  { harness, model, signIn = true }: { harness: RuntimeName; model: string | null | undefined; /** False leaves the sign-in out. */ signIn?: boolean },
  overrides: Partial<SetupBlockerDeps> = {},
): Promise<SetupBlocker | null> {
  const deps = { ...defaultDeps, ...overrides };
  const { targets } = deps.installs();
  if (!targets.tools.block && !targets.herdr.block && deps.installsByItself() && await toolsMissing(harness, deps)) {
    return { blocker: 'tools', agent: null };
  }

  const agent = installableAgent(harness);
  // npm first puts a text file at `claude.exe` and replaces it at the end, so a program found before that is none.
  if (agent && targets[agent].job.state === 'running') return { blocker: 'coding-agent', agent };
  const program = await deps.program(harness);
  if (!program) return agent && !targets[agent].block ? { blocker: 'coding-agent', agent } : null;

  const spendsClaudeSignIn = runsClaudeCode(harness) && (!model || getProviderForModel(model).name === 'anthropic');
  if (!signIn || !spendsClaudeSignIn || (await deps.claudeLogin()).ok) return null;
  return await claudeSaysNo(program, deps) ? { blocker: 'sign-in', agent } : null;
}
