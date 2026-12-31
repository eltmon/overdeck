/**
 * Pi-family launch profiles (PAN-5212).
 *
 * pi (the Pi Coding Agent, binary `pi`) and oh-my-pi (binary `omp`, PAN-1989)
 * share one launch kind (`ohmypi-rpc`), the rpc.in FIFO, the ready.json
 * extension handshake and the `<agentDir>/sessions` v3 JSONL layout. What
 * differs between them is data, kept here so callers look up a profile
 * instead of comparing harness names (PAN-4562). Each difference was verified
 * against pi 0.85.0 and omp 17.4.1 in .pan/pi-vs-omp.md.
 *
 * Leaf module: imports only node and paths.ts. The paths.ts exports are read
 * inside the profile functions, never at import time, so a test that mocks
 * paths.js without them can still import this module.
 */
import { homedir } from 'node:os'
import { join } from 'node:path'

import { ohmypiExtensionCandidates, piExtensionCandidates, resolveOhmypiExtensionPath, resolvePiExtensionPath } from '../paths.js'

export type PiFamilyHarness = 'pi' | 'ohmypi'

export interface PiFamilyProfile {
  readonly harness: PiFamilyHarness
  /** CLI binary the launcher runs. */
  readonly binary: 'pi' | 'omp'
  /** Flag that reopens a stored session by id. pi's `--resume` is a picker, so pi resumes with `--session <id>`. */
  readonly resumeFlag: '--session' | '--resume'
  /**
   * Flags every launch carries. pi: `--no-approve`, so a project-trust dialog
   * (shown in TUI mode for `.pi/` or `.agents/skills` resources) never blocks
   * a conversation; RPC mode already ignores those resources.
   */
  readonly launchArgs: readonly string[]
  /** The harness's own agent dir, which holds its user `models.json`. */
  readonly userAgentDir: () => string
  /** The user model registry in that dir: the harness reads the first that exists; the last is the one to create (PAN-8204). */
  readonly registryFiles: readonly string[]
  /** How that registry says "read the key from this variable". */
  readonly keyReference: (variable: string) => string
  /** Candidate paths of the Overdeck extension bundle, in resolution order. */
  readonly extensionCandidates: () => string[]
  /** First existing extension bundle, or null when none is built. */
  readonly resolveExtensionPath: () => string | null
  /** The launch checks omp's own openai-codex login before an OpenAI-model start. */
  readonly checksOmpCodexAuth: boolean
  /**
   * Overdeck provider → this harness's provider id, where it differs from the
   * shared map in `piProviderForModel` (providers.ts). pi: MiMo keys are
   * token-plan SGP keys, which pi serves as `xiaomi-token-plan-sgp`; Nous is a
   * custom `nous` provider that pi-models.ts provisions.
   */
  readonly providerOverrides: Readonly<Record<string, string>>
  /**
   * The extension's ready.json (written at session_start) means the TUI takes
   * input, so conversation readiness can wait on it (PAN-5223). pi: true,
   * verified (ready.json 1.5 s after launch, prompt accepted). omp: false; its
   * TUI wait also holds for MCP servers to finish connecting.
   */
  readonly readyFileMeansInteractive: boolean
}

const PROFILES: Record<PiFamilyHarness, PiFamilyProfile> = {
  pi: {
    harness: 'pi',
    binary: 'pi',
    resumeFlag: '--session',
    launchArgs: ['--no-approve'],
    userAgentDir: () => process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), '.pi', 'agent'),
    registryFiles: ['models.json'],
    keyReference: (variable) => ['$', variable].join(''),
    extensionCandidates: () => piExtensionCandidates(),
    resolveExtensionPath: () => resolvePiExtensionPath(),
    checksOmpCodexAuth: false,
    providerOverrides: { mimo: 'xiaomi-token-plan-sgp', nous: 'nous' },
    readyFileMeansInteractive: true,
  },
  ohmypi: {
    harness: 'ohmypi',
    binary: 'omp',
    resumeFlag: '--resume',
    launchArgs: [],
    userAgentDir: () => join(homedir(), '.omp', 'agent'),
    registryFiles: ['models.yml', 'models.json'],
    keyReference: (variable) => variable,
    extensionCandidates: () => ohmypiExtensionCandidates(),
    resolveExtensionPath: () => resolveOhmypiExtensionPath(),
    checksOmpCodexAuth: true,
    providerOverrides: {},
    readyFileMeansInteractive: false,
  },
}

/**
 * The profile for a pi-family harness. Any other value gets the ohmypi
 * profile, which is what every pi-family launch used before PAN-5212.
 */
export function getPiFamilyProfile(harness: string | null | undefined): PiFamilyProfile {
  return harness && Object.hasOwn(PROFILES, harness) ? PROFILES[harness as PiFamilyHarness] : PROFILES.ohmypi
}
