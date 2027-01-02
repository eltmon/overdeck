import { isTrialProcess } from './trial/identity.js';

export type BootGateSource = 'flag' | 'env' | 'default';

export type BootGateOptions = {
  deacon?: boolean;
  resume?: boolean;
  noResume?: boolean;
};

export type BootGateState = {
  deacon: { enabled: boolean; source: BootGateSource };
  resume: { enabled: boolean; source: BootGateSource };
};

const TRUTHY_GATE_VALUES = new Set(['1', 'true', 'yes']);

export const DEACON_GATE_SOURCE_ENV = 'OVERDECK_DEACON_GATE_SOURCE';
export const RESUME_GATE_SOURCE_ENV = 'OVERDECK_RESUME_GATE_SOURCE';

function isTruthyGateValue(value: string | undefined): boolean {
  return TRUTHY_GATE_VALUES.has(value?.trim().toLowerCase() ?? '');
}

/**
 * The single answer to "is this a peer dashboard process?".
 *
 * A peer is a read/UI process that shares another dashboard's `~/.overdeck`:
 * a workspace container, an isolated verification host, an operator's throwaway
 * `node dist/dashboard/server.js` boot. It is never a second orchestrator, so
 * it must not poll trackers, run destructive migrations, or start anything that
 * can spawn an agent (PAN-1817, PAN-3917 fix10).
 *
 * Reads the raw env, not the normalized boot gates: `applyBootGateEnv` only
 * runs under `pan up`, and the incident that made this necessary was a hand-run
 * `OVERDECK_DISABLE_DEACON=1 node dist/dashboard/server.js`.
 */
export function isPeerDashboardProcess(env: NodeJS.ProcessEnv = process.env): boolean {
  return isTruthyGateValue(env.OVERDECK_DISABLE_DEACON);
}

/**
 * Whether this dashboard runs the services that only the owner of a home may run, such as the sync and the watch
 * over conversations. A peer shares the home of another dashboard. A trial (PAN-8467) is a peer, so nothing in it
 * merges, polls or cleans up, but its home is its own.
 */
export function servesOwnHome(env: NodeJS.ProcessEnv = process.env): boolean {
  return !isPeerDashboardProcess(env) || isTrialProcess(env);
}

/**
 * Whether this dashboard hosts machine links (PAN-4645 D-4645-21): the channel
 * listener accepts peers and the link supervisor runs. True on the primary
 * dashboard; a peer-mode process (OVERDECK_DISABLE_DEACON=1) opts in with
 * OVERDECK_ANYWHERE_SUPERVISOR=1, which scripts/anywhere/two-machine-smoke.mjs
 * sets for its two isolated dashboards.
 */
export function hostsMachineLinks(env: NodeJS.ProcessEnv = process.env): boolean {
  return !isPeerDashboardProcess(env) || isTruthyGateValue(env.OVERDECK_ANYWHERE_SUPERVISOR);
}

function gateSourceFromEnv(value: string | undefined): BootGateSource | null {
  const normalized = value?.trim().toLowerCase();
  if (normalized === 'flag' || normalized === 'env' || normalized === 'default') return normalized;
  return null;
}

export function resolveBootGates(
  options: BootGateOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): BootGateState {
  const explicitNoResume = options.noResume === true || options.resume === false;
  const deaconEnvDisabled = isTruthyGateValue(env.OVERDECK_DISABLE_DEACON);
  const resumeEnvDisabled = isTruthyGateValue(env.OVERDECK_NO_RESUME);
  const resumeEnvEnabled = isTruthyGateValue(env.OVERDECK_RESUME);
  const deaconSource = gateSourceFromEnv(env[DEACON_GATE_SOURCE_ENV]);
  const resumeSource = gateSourceFromEnv(env[RESUME_GATE_SOURCE_ENV]);

  const deacon = options.deacon === true
    ? { enabled: true, source: 'flag' as const }
    : options.deacon === false
      ? { enabled: false, source: 'flag' as const }
      : {
          enabled: !deaconEnvDisabled,
          source: deaconSource ?? (deaconEnvDisabled ? 'env' as const : 'default' as const),
        };

  // The resume gate is ON by default. The deacon auto-resume ladder and the boot
  // `hold_all` reconciliation were deleted. A stopped conversation comes back
  // only on a trigger (a queued or scheduled message, native /compact,
  // `pan flywheel resume`, a Resume action). A dashboard restart never touches
  // live sessions. A work agent that crashed (no recorded stop) is resumed by
  // the deacon-lite routine resumeCrashedWorkAgents (PAN-5354). `--no-resume` /
  // OVERDECK_NO_RESUME=1 marks a human-driven boot: that routine resumes nothing,
  // no autonomous backlog sequencer pass runs, and `pan status` reports it. Conversations a terminal-backend restart stopped
  // are offered as one Needs-you row (PAN-5091), because many starts at once can fill
  // the memory again. Resuming them by itself is not built yet.
  const resume = options.resume === true
    ? { enabled: true, source: 'flag' as const }
    : explicitNoResume
      ? { enabled: false, source: 'flag' as const }
      : resumeEnvDisabled
        ? { enabled: false, source: resumeSource ?? 'env' as const }
        : resumeEnvEnabled
          ? { enabled: true, source: resumeSource ?? 'env' as const }
          : { enabled: true, source: resumeSource ?? 'default' as const };

  return { deacon, resume };
}

export function applyBootGateEnv(
  env: NodeJS.ProcessEnv,
  options: BootGateOptions = {},
): NodeJS.ProcessEnv {
  return writeBootGateEnv(env, resolveBootGates(options, env));
}

/**
 * Stamp a resolved gate state into `env` so `resolveBootGates(env)` reads it
 * back unchanged, source included. `pan reload` seeds the replacement server's
 * env with the running server's gates this way (PAN-3899), so a deploy keeps
 * the Deacon/resume choice of the last `pan restart` instead of relabelling it.
 */
export function writeBootGateEnv(env: NodeJS.ProcessEnv, gates: BootGateState): NodeJS.ProcessEnv {
  if (gates.deacon.enabled) {
    delete env.OVERDECK_DISABLE_DEACON;
  } else {
    env.OVERDECK_DISABLE_DEACON = '1';
  }
  env[DEACON_GATE_SOURCE_ENV] = gates.deacon.source;

  if (gates.resume.enabled) {
    // Default is ON, so absence already means on — but stamp OVERDECK_RESUME=1
    // explicitly (and clear any inherited OVERDECK_NO_RESUME) so child processes
    // and code that reads the raw env resolve resume unambiguously.
    delete env.OVERDECK_NO_RESUME;
    env.OVERDECK_RESUME = '1';
  } else {
    delete env.OVERDECK_RESUME;
    env.OVERDECK_NO_RESUME = '1';
  }
  env[RESUME_GATE_SOURCE_ENV] = gates.resume.source;

  return env;
}

/** Parse a `bootGates` value reported by another process; null when malformed. */
export function parseBootGateState(value: unknown): BootGateState | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const gate = (raw: unknown): { enabled: boolean; source: BootGateSource } | null => {
    if (!raw || typeof raw !== 'object') return null;
    const { enabled, source } = raw as Record<string, unknown>;
    const parsedSource = typeof source === 'string' ? gateSourceFromEnv(source) : null;
    return typeof enabled === 'boolean' && parsedSource ? { enabled, source: parsedSource } : null;
  };
  const deacon = gate(record.deacon);
  const resume = gate(record.resume);
  return deacon && resume ? { deacon, resume } : null;
}

export function formatBootGateState(state: BootGateState): string {
  return `deacon=${state.deacon.enabled ? 'on' : 'off'} source=${state.deacon.source} ` +
    `resume=${state.resume.enabled ? 'on' : 'off'} source=${state.resume.source}`;
}
