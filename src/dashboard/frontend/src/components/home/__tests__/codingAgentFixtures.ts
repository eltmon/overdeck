/**
 * PAN-6202 fixtures: `codingAgents` reports for the PRD §4 truth-table cases
 * A–F and G (PAN-8321), plus the catalog checks for the five suggested coding agents.
 */
import type { CodingAgentStatus, CodingAgentsReport } from '../setUpReport';

export const CODING_AGENT_INSTALL = {
  claude: 'curl -fsSL https://claude.ai/install.sh | bash',
  codex: 'npm install -g @openai/codex',
  pi: 'npm install -g @earendil-works/pi-coding-agent',
  opencode: 'npm install -g opencode-ai',
  agy: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
} as const;

type AgentId = keyof typeof CODING_AGENT_INSTALL;

const AGENT_META: Record<AgentId, { harness: string; label: string; shortLabel: string }> = {
  claude: { harness: 'claude-code', label: 'Claude Code', shortLabel: 'Claude' },
  codex: { harness: 'codex', label: 'Codex', shortLabel: 'Codex' },
  pi: { harness: 'pi', label: 'Pi', shortLabel: 'Pi' },
  opencode: { harness: 'opencode', label: 'OpenCode', shortLabel: 'OpenCode' },
  agy: { harness: 'antigravity', label: 'Google Antigravity', shortLabel: 'Google Antigravity' },
};

const SIGN_IN_COMMANDS: Record<AgentId, string[]> = {
  claude: ['claude', '/login'],
  codex: ['codex login'],
  pi: [],
  opencode: [],
  agy: ['agy login'],
};

/** Catalog checks for the five suggested coding agents; `installed` lists the found ones. */
export function codingAgentChecks(installed: AgentId[] = []) {
  return (Object.keys(CODING_AGENT_INSTALL) as AgentId[]).map((id) => ({
    id,
    name: AGENT_META[id].label,
    required: false,
    purpose: 'p',
    found: installed.includes(id),
    version: installed.includes(id) ? '1.0' : null,
    install: { linux: CODING_AGENT_INSTALL[id], mac: CODING_AGENT_INSTALL[id], win: CODING_AGENT_INSTALL[id] },
  }));
}

function agent(id: AgentId, installed: boolean, signIn: CodingAgentStatus['signIn']): CodingAgentStatus {
  const missing = signIn === 'missing';
  return {
    ...AGENT_META[id],
    prerequisiteId: id,
    installed,
    signIn,
    signInDetail: missing ? 'Not signed in' : signIn === 'ok' ? 'Signed in' : null,
    signInCommands: missing ? SIGN_IN_COMMANDS[id] : [],
    signInHint: null,
    ready: installed && !missing,
  };
}

function report(
  state: CodingAgentsReport['state'],
  signInHarness: string | null,
  agents: Record<AgentId, [installed: boolean, signIn: CodingAgentStatus['signIn']]>,
): CodingAgentsReport {
  return {
    state,
    defaultModel: 'claude-sonnet-5-5',
    defaultHarness: 'claude-code',
    signInHarness,
    agents: (Object.keys(agents) as AgentId[]).map((id) => agent(id, ...agents[id])),
  };
}

const NONE: [boolean, CodingAgentStatus['signIn']] = [false, 'unchecked'];

/** The PRD §4 truth table; every case has the seeded Claude default model. */
export const CODING_AGENT_CASES = {
  /** Codex signed in; no Claude. */
  A: report('ready', null, { claude: NONE, codex: [true, 'ok'], pi: NONE, opencode: NONE, agy: NONE }),
  /** Nothing installed. */
  B: report('none-installed', null, { claude: NONE, codex: NONE, pi: NONE, opencode: NONE, agy: NONE }),
  /** Claude installed, signed out; nothing else. */
  C: report('needs-sign-in', 'claude-code', { claude: [true, 'missing'], codex: NONE, pi: NONE, opencode: NONE, agy: NONE }),
  /** Codex installed, signed out; no Claude. */
  D: report('needs-sign-in', 'codex', { claude: NONE, codex: [true, 'missing'], pi: NONE, opencode: NONE, agy: NONE }),
  /** Claude installed signed out, Codex signed in. */
  E: report('ready', 'claude-code', { claude: [true, 'missing'], codex: [true, 'ok'], pi: NONE, opencode: NONE, agy: NONE }),
  /** agy installed, nobody signed in; nothing else. */
  G: report('needs-sign-in', 'antigravity', { claude: NONE, codex: NONE, pi: NONE, opencode: NONE, agy: [true, 'missing'] }),
  /** Claude signed in. */
  F: report('ready', 'claude-code', { claude: [true, 'ok'], codex: NONE, pi: NONE, opencode: NONE, agy: NONE }),
} as const;

/** The installed catalog ids for each case, so checks agree with the report. */
export const CODING_AGENT_CASE_INSTALLED: Record<keyof typeof CODING_AGENT_CASES, AgentId[]> = {
  A: ['codex'],
  B: [],
  C: ['claude'],
  D: ['codex'],
  E: ['claude', 'codex'],
  F: ['claude'],
  G: ['agy'],
};
