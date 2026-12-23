/**
 * Conversation liveness view (PAN-3921 FR-8, extracted from
 * conversation-lifecycle.ts by PAN-5804): one poll tick's batched verdicts on
 * which conversation sessions are gone, built from the tmux runtime census plus
 * Herdr's agent inventory.
 */

import {
  getRuntimeCensus,
  refreshRuntimeCensus,
  runtimeCensusHasHarnessProcess,
  type RuntimeCensus,
} from '../../../lib/runtime-census.js';
import { isHarnessProcessAlive } from '../../../lib/tmux.js';
import { herdrSessionName, herdrSocketPath, hostTerminalBackendName } from '../../../lib/terminal-backends/select.js';
import { listHerdrAgents } from '../../../lib/terminal-backends/herdr.js';
import { probeHerdrServer } from '../../../lib/herdr-setup/server-probe.js';
import { conversationHarnessAlive } from '../../../lib/overdeck/conversation-liveness.js';
import type { TerminalBackendName } from '../../../lib/terminal-backends/types.js';

// New conversations that have not yet had time to start their tmux session should
// not be marked ended — the session is still spawning in the background.
export const SPAWN_GRACE_PERIOD_MS = 30_000;
/** AGENT_DETECT_TIMEOUT_MS (60s, terminal-backends/herdr.ts) + SPAWN_GRACE_PERIOD_MS (PAN-3921). */
export const HERDR_SPAWN_GRACE_PERIOD_MS = 90_000;

/**
 * One tick's liveness verdicts (PAN-3921 FR-8). On tmux it is the runtime
 * census, plus Herdr's inventory when its socket answers: after a flip back to
 * tmux, a conversation launched on Herdr still runs there and must not be
 * ended while its harness lives (rollback safety). On Herdr it is Herdr's agent inventory, with the
 * tmux census consulted only for a conversation Herdr does not hold — one
 * launched before the host moved to Herdr still runs in its tmux session.
 */
export interface ConversationLivenessView {
  readonly sampledAt: number;
  readonly census: RuntimeCensus;
  readonly graceMs: number;
  /** Every live session this tick's inventories list: the configured backend's, plus legacy tmux ones on Herdr. */
  readonly liveSessions: ReadonlySet<string>;
  /** The session/pane is gone entirely. */
  sessionGone(tmuxSession: string): boolean;
  /** The session/pane is there but its harness has exited. */
  harnessGone(tmuxSession: string): Promise<boolean>;
  /** Fresh probe used before resurrecting an ended row. */
  harnessAlive(tmuxSession: string): Promise<boolean>;
  /**
   * PAN-5804 (FR-9): the view can vouch for legacy tmux sessions — the census
   * answered, or tmux is provably absent (no server, no socket, no binary).
   */
  readonly legacyKnown: boolean;
  /**
   * PAN-5804 (FR-2): the backend whose inventory this tick positively lists the
   * session alive on, or null when none does. "Not proven gone" is not alive.
   */
  listedAlive(tmuxSession: string): Promise<TerminalBackendName | null>;
}

interface HerdrConversationInventory {
  readonly alive: ReadonlySet<string>;
  readonly exited: ReadonlySet<string>;
}

/** Why Herdr, as the configured backend, did not answer the last view; null when it did, and on a tmux host. */
let herdrReadError: string | null = null;

/** The configured backend's own last error, for the skipped-tick log (PAN-7053). */
export function lastHerdrReadError(): string | null {
  return herdrReadError;
}

/** Herdr's live and exited agents by name, or null when the socket did not answer. */
async function readHerdrConversationInventory(
  onError: (reason: string) => void = () => {},
): Promise<HerdrConversationInventory | null> {
  try {
    const agents = await listHerdrAgents();
    return {
      alive: new Set(agents.filter((agent) => agent.state !== 'exited').map((agent) => agent.agentId)),
      exited: new Set(agents.filter((agent) => agent.state === 'exited').map((agent) => agent.agentId)),
    };
  } catch (error) {
    onError(error instanceof Error ? error.message : String(error));
    return null;
  }
}

/**
 * Every Herdr pane dies with its server, so a server proven dead holds no agent
 * (PAN-7053). Only the boot repair asks: mid-run, a crashed server is back in
 * seconds, and the poll must leave the rows alone for the restart offer.
 */
async function emptyInventoryWhenServerIsDead(): Promise<HerdrConversationInventory | null> {
  const server = await probeHerdrServer({ session: herdrSessionName(), socket: herdrSocketPath() });
  return server.state === 'dead' ? { alive: new Set(), exited: new Set() } : null;
}

function tmuxView(census: RuntimeCensus, herdr: HerdrConversationInventory | null): ConversationLivenessView {
  const onHerdr = (name: string) => herdr?.alive.has(name) ?? false;
  return {
    sampledAt: census.sampledAt,
    census,
    graceMs: SPAWN_GRACE_PERIOD_MS,
    liveSessions: census.sessionNames,
    sessionGone: (name) => !census.sessionNames.has(name) && !onHerdr(name),
    harnessGone: async (name) => !onHerdr(name) && census.sessionNames.has(name)
      && !(await runtimeCensusHasHarnessProcess(census, name)),
    harnessAlive: async (name) => (await isHarnessProcessAlive(name)) || onHerdr(name),
    legacyKnown: true,
    listedAlive: async (name) => {
      if (census.sessionNames.has(name) && (await runtimeCensusHasHarnessProcess(census, name))) return 'tmux';
      return onHerdr(name) ? 'herdr' : null;
    },
  };
}

/**
 * Census errors that prove no legacy tmux session can exist: no server on the
 * socket, no socket file, a socket file with no listener, or no tmux binary on
 * PATH (PAN-5168). Any other connect failure, such as `Permission denied`,
 * proves nothing (PAN-5804).
 */
const NO_TMUX_SERVER = /no server running on|error connecting to .*\((No such file or directory|Connection refused)\)|spawn tmux ENOENT/i;

/**
 * Whether the census can answer for legacy tmux sessions. No tmux at all is
 * the normal state of a Herdr host and means "no legacy session"; any other
 * census failure (a `list-panes` timeout under load) means "unknown".
 */
function legacyCensusKnown(census: RuntimeCensus): boolean {
  return census.available || NO_TMUX_SERVER.test(census.error ?? '');
}

function herdrView(inventory: HerdrConversationInventory, census: RuntimeCensus, sampledAt: number): ConversationLivenessView {
  const legacySession = (name: string) => census.available && census.sessionNames.has(name);
  // A name Herdr does not list, while the census could not answer, is unknown:
  // never gone (review of #4104, F1 — a failed census once ended every legacy conversation).
  const unknown = (name: string) => !inventory.alive.has(name) && !inventory.exited.has(name) && !legacyCensusKnown(census);
  return {
    sampledAt,
    census,
    graceMs: HERDR_SPAWN_GRACE_PERIOD_MS,
    liveSessions: new Set([...inventory.alive, ...(census.available ? census.sessionNames : [])]),
    sessionGone: (name) => !unknown(name) && !inventory.alive.has(name) && !inventory.exited.has(name) && !legacySession(name),
    harnessGone: async (name) => {
      if (inventory.alive.has(name)) return false;
      if (inventory.exited.has(name)) return true;
      if (unknown(name)) return false;
      return legacySession(name) && !(await runtimeCensusHasHarnessProcess(census, name));
    },
    harnessAlive: (name) => conversationHarnessAlive(name),
    legacyKnown: legacyCensusKnown(census),
    listedAlive: async (name) => {
      if (inventory.alive.has(name)) return 'herdr';
      return legacySession(name) && (await runtimeCensusHasHarnessProcess(census, name)) ? 'tmux' : null;
    },
  };
}

/**
 * The tick's liveness view, or null when the backend could not be read (mark
 * nothing). `deadServerIsEmpty` reads a Herdr server proven dead as one that
 * holds no agents, instead of as unanswered.
 */
export async function readConversationLivenessView(
  fresh: boolean,
  options: { deadServerIsEmpty?: boolean } = {},
): Promise<ConversationLivenessView | null> {
  herdrReadError = null;
  const census = fresh ? await refreshRuntimeCensus() : await getRuntimeCensus();
  if ((await hostTerminalBackendName()) !== 'herdr') {
    return census.available ? tmuxView(census, await readHerdrConversationInventory()) : null;
  }
  const sampledAt = Date.now();
  const inventory = await readHerdrConversationInventory((reason) => { herdrReadError = reason; })
    ?? (options.deadServerIsEmpty ? await emptyInventoryWhenServerIsDead() : null);
  return inventory ? herdrView(inventory, census, sampledAt) : null;
}
