/**
 * The one liveness door for conversations (PAN-3921 FR-7).
 *
 * Conversations launch through `launchAgentPane`, so on a Herdr host their pane
 * is a Herdr pane named `conv-<name>` and no tmux session exists. Every
 * conversation liveness read goes through here instead of asking tmux, or a
 * healthy Herdr-hosted conversation would read as dead everywhere.
 *
 * On Herdr:
 * - `indeterminate` (the socket did not answer) reads as alive, the rule
 *   `isAlive` applies to agents: a Herdr outage must never end every
 *   conversation at once.
 * - `absent` falls back to tmux through the shared 2 s session-name snapshot
 *   (`tmux-session-snapshot.ts`, PAN-5812). A conversation launched before the
 *   host moved to Herdr still runs in its tmux session, which Herdr knows
 *   nothing about. Herdr hosts never launch new tmux sessions, so a 2 s-old
 *   list cannot hide a new one.
 * - `exited` is dead: the pane is back at its shell, the harness is gone.
 *
 * A look without an answer is not a death (PAN-8358). Of tmux's answers only
 * "no such session", "no server" and a pane that holds nothing but shells and
 * `sleep` say that a harness ended (`isHarnessProcessAlive`). When the shared
 * list itself could not be read, `conversationHarnessAlive` asks `has-session`
 * about the one session; a tmux that answers neither reads as dead, so that a
 * tmux that never answers cannot block every Resume.
 *
 * On tmux every read asks tmux first, and then Herdr when its socket answers
 * (rollback safety): a conversation launched on Herdr keeps running in its
 * Herdr pane after the host flips to `terminal.backend: tmux`, and reading it
 * as dead would end its row and let a Resume start a second harness on the
 * same transcript. There only a Herdr `alive` counts; an unreachable Herdr is
 * the normal state of a tmux host, never evidence of life.
 */
import { Effect } from 'effect';

import { queryTmuxSession } from '../agents/tmux-session-query.js';
import { noteHostToolSpawnFailed, resolveHostTool } from '../host-tools.js';
import { isHarnessProcessAlive, listSessionNames, sessionExists } from '../tmux.js';
import { tmuxSessionNameSnapshot } from '../tmux-session-snapshot.js';
import { readTmuxSessions } from '../tmux-sessions.js';
import { hostTerminalBackendName } from '../terminal-backends/select.js';
import type { HerdrLivenessProbe } from '../terminal-backends/herdr.js';
import type { AgentState, TerminalBackendName } from '../terminal-backends/types.js';

/** Test seams. Production callers pass nothing. */
export interface ConversationLivenessDeps {
  readonly backend?: TerminalBackendName;
  readonly probeHerdr?: (name: string) => Promise<HerdrLivenessProbe>;
  readonly listHerdr?: () => Promise<readonly { readonly agentId: string; readonly state: AgentState }[]>;
  readonly sessionExists?: (name: string) => Promise<boolean>;
  readonly listSessionNames?: () => Promise<readonly string[]>;
  readonly harnessAlive?: (name: string) => Promise<boolean>;
  readonly sleep?: (ms: number) => Promise<void>;
}

const WAIT_POLL_MS = 250;

async function backendOf(deps: ConversationLivenessDeps): Promise<TerminalBackendName> {
  return deps.backend ?? (await hostTerminalBackendName());
}

/**
 * The shared snapshot's answer for one name. Only a list that could not be read
 * asks tmux about this one session (PAN-8358).
 */
async function inSnapshotOrTmuxSaysSo(name: string): Promise<boolean> {
  const sessions = await readTmuxSessions();
  if (sessions.names.has(name)) return true;
  return sessions.failed === true && (await queryTmuxSession(name)) === 'exists';
}

/**
 * `via` (Herdr host only): `snapshot` (PAN-5812 FR-7) answers the legacy tmux
 * check from the shared 2 s session-name snapshot instead of one `has-session`
 * each; `snapshot-or-ask` does too, for the harness check.
 */
function tmuxSessionExists(name: string, deps: ConversationLivenessDeps, via?: 'snapshot' | 'snapshot-or-ask'): Promise<boolean> {
  if (deps.sessionExists) return deps.sessionExists(name);
  if (resolveHostTool('tmux') === null) return Promise.resolve(false); // PAN-5168: no tmux, no tmux session
  if (via === 'snapshot') return tmuxSessionNameSnapshot().then((names) => names.has(name));
  if (via === 'snapshot-or-ask') return inSnapshotOrTmuxSaysSo(name);
  return Effect.runPromise(sessionExists(name)).catch((error) => {
    noteHostToolSpawnFailed('tmux', error);
    return false;
  });
}

function tmuxSessionNames(deps: ConversationLivenessDeps): Promise<readonly string[]> {
  if (deps.listSessionNames) return deps.listSessionNames();
  if (resolveHostTool('tmux') === null) return Promise.resolve([] as string[]); // PAN-5168
  return Effect.runPromise(listSessionNames()).catch((error) => {
    noteHostToolSpawnFailed('tmux', error);
    return [] as string[];
  });
}

function tmuxHarnessAlive(name: string, deps: ConversationLivenessDeps): Promise<boolean> {
  if (deps.harnessAlive) return deps.harnessAlive(name);
  if (resolveHostTool('tmux') === null) return Promise.resolve(false); // PAN-5168
  return isHarnessProcessAlive(name).catch((error) => {
    noteHostToolSpawnFailed('tmux', error);
    return false;
  });
}

async function probeHerdr(name: string, deps: ConversationLivenessDeps): Promise<HerdrLivenessProbe> {
  try {
    if (deps.probeHerdr) return await deps.probeHerdr(name);
    const { probeHerdrAgentLiveness } = await import('../terminal-backends/herdr.js');
    return await probeHerdrAgentLiveness(name);
  } catch (cause) {
    return { kind: 'indeterminate', reason: cause instanceof Error ? cause.message : String(cause) };
  }
}

async function herdrReportsAlive(name: string, deps: ConversationLivenessDeps): Promise<boolean> {
  return (await probeHerdr(name, deps)).kind === 'alive';
}

async function listHerdr(deps: ConversationLivenessDeps): Promise<readonly { readonly agentId: string; readonly state: AgentState }[]> {
  if (deps.listHerdr) return deps.listHerdr();
  const { listHerdrAgents } = await import('../terminal-backends/herdr.js');
  return listHerdrAgents();
}

/** Does the conversation's pane (Herdr) or session (tmux) exist and run something? */
export async function conversationSessionAlive(name: string, deps: ConversationLivenessDeps = {}): Promise<boolean> {
  if ((await backendOf(deps)) !== 'herdr') {
    return (await tmuxSessionExists(name, deps)) || (await herdrReportsAlive(name, deps));
  }
  const probe = await probeHerdr(name, deps);
  if (probe.kind === 'absent') return tmuxSessionExists(name, deps, 'snapshot');
  return probe.kind !== 'exited';
}

/** Is the conversation's harness process still running? */
export async function conversationHarnessAlive(name: string, deps: ConversationLivenessDeps = {}): Promise<boolean> {
  if ((await backendOf(deps)) !== 'herdr') {
    return (await tmuxHarnessAlive(name, deps)) || (await herdrReportsAlive(name, deps));
  }
  const probe = await probeHerdr(name, deps);
  if (probe.kind !== 'absent') return probe.kind !== 'exited';
  return (await tmuxSessionExists(name, deps, 'snapshot-or-ask')) && (await tmuxHarnessAlive(name, deps));
}

/**
 * Names of every live conversation pane or session: every Herdr agent not
 * `exited`, plus every tmux session. On Herdr, null when Herdr did not answer —
 * the caller must treat liveness as unknown, never as "nothing is alive". On
 * tmux an unreachable Herdr adds nothing.
 */
export async function listLiveConversationSessions(
  deps: ConversationLivenessDeps = {},
): Promise<ReadonlySet<string> | null> {
  if ((await backendOf(deps)) !== 'herdr') {
    const names = new Set(await tmuxSessionNames(deps));
    const herdrAgents = await listHerdr(deps).catch(() => []);
    for (const agent of herdrAgents) {
      if (agent.state !== 'exited' && agent.agentId.startsWith('conv-')) names.add(agent.agentId);
    }
    return names;
  }
  let agents: readonly { readonly agentId: string; readonly state: AgentState }[];
  try {
    agents = await listHerdr(deps);
  } catch {
    return null;
  }
  const names = new Set(agents.filter((agent) => agent.state !== 'exited').map((agent) => agent.agentId));
  for (const name of deps.listSessionNames ? await deps.listSessionNames() : await tmuxSessionNameSnapshot()) names.add(name);
  return names;
}

/** Wait until the conversation's pane or session is alive; throws after `timeoutMs`. */
export async function waitForConversationSession(
  name: string,
  timeoutMs = 30_000,
  deps: ConversationLivenessDeps = {},
): Promise<void> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await conversationSessionAlive(name, deps)) return;
    await sleep(WAIT_POLL_MS);
  }
  throw new Error(`Timed out waiting for conversation session ${name}`);
}

/**
 * Close a conversation's pane wherever it runs: its Herdr pane and its tmux
 * session alike, whichever backend the host selects now. A stop or respawn
 * that only reached the host's current backend would leave the other one's
 * harness running on the same transcript after a backend flip.
 */
export async function closeConversationPane(name: string): Promise<void> {
  const [{ closeAgentPane }, { resolveTerminalBackend }] = await Promise.all([
    import('../terminal-backends/launch.js'),
    import('../terminal-backends/registry.js'),
  ]);
  await closeAgentPane(name, resolveTerminalBackend('herdr'));
}
