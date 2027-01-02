/**
 * Coding-agent readiness (PAN-6202 FR-1).
 *
 * One answer to "can this machine start agents, and with which coding agent?"
 * for `/api/prerequisites`, `pan doctor` and `pan install`. For each supported
 * coding agent it reports installed (the shared prerequisite catalog, FR-2),
 * sign-in (`ok` / `missing` / `unchecked`) and ready (installed and not
 * `missing`), plus the default harness, the one harness whose sign-in row
 * setup shows, and the overall state.
 *
 * Per-harness behavior lives in the CODING_AGENT_SETUP table, keyed by
 * RuntimeName — never in `harness === '<name>'` branches. Sign-in probes run
 * only for installed agents, are async, and never throw out of the report.
 * The dashboard server imports this module: no execSync here.
 */
import type { NormalizedConfig } from './config-yaml.js';
import type { RuntimeName } from './runtimes/types.js';
import type { PrerequisiteCheck } from './system-prerequisites.js';
import { loadConfigSync } from './config-yaml.js';
import { checkSystemPrerequisite } from './system-prerequisites.js';
import { getBuiltInDefaultHarness, getProviderForModel, PROVIDERS } from './providers.js';
import { checkClaudeLogin } from './first-run-checks.js';
import { classifyNativeCodexAuth } from './codex-auth.js';
import { readCodexAuthFile } from './diagnostics/harness.js';
import { ANTIGRAVITY_AUTH_REQUIRED, readAntigravityAuthStatus, type AntigravityAuthMethod } from './antigravity-auth.js';
import { readGrokSignIn } from './grok-sign-in.js';
import { openAiRoute } from './openai-route.js';
import { getPiCodexAuthStatus } from './pi-codex-auth.js';

export type CodingAgentSignIn = 'ok' | 'missing' | 'unchecked';
export type CodingAgentsState = 'ready' | 'needs-sign-in' | 'none-installed';

export interface CodingAgentStatus {
  harness: RuntimeName;
  label: string;
  shortLabel: string;
  /** Catalog id in the prerequisite catalog, e.g. 'claude'. */
  prerequisiteId: string;
  installed: boolean;
  signIn: CodingAgentSignIn;
  /** e.g. 'Signed in (max)', 'Not signed in'; null when not checked. */
  signInDetail: string | null;
  /** Commands that fix a missing sign-in; empty when none does. */
  signInCommands: string[];
  /** Text fix when no command fixes a missing sign-in. */
  signInHint: string | null;
  ready: boolean;
}

export interface CodingAgentsReport {
  state: CodingAgentsState;
  defaultModel: string | null;
  defaultHarness: RuntimeName | null;
  signInHarness: RuntimeName | null;
  /** Table order (CODING_AGENT_SETUP). */
  agents: CodingAgentStatus[];
}

/** Prerequisite ids whose install commands setup offers when none is installed (PAN-6202 D9). */
export const SUGGESTED_CODING_AGENT_IDS = ['claude', 'codex', 'pi', 'opencode'] as const;

type ReadinessConfig = Pick<NormalizedConfig, 'defaultConversationModel' | 'providerHarnesses' | 'apiKeys'>;

export interface CodingAgentDeps {
  loadConfig: () => ReadinessConfig;
  isInstalled: (prerequisiteId: string) => Promise<boolean>;
  claudeLogin: (options: { force?: boolean }) => Promise<{ ok: boolean; detail: string }>;
  readCodexAuth: () => Promise<string | null>;
  readGrokSignIn: () => Promise<{ signedIn: boolean; reason: string }>;
  readAntigravityAuth: () => Promise<{ ready: boolean; method: AntigravityAuthMethod | null }>;
  piCodexAuth: () => Promise<{ status: string }>;
  /** This agent's launch on the model would use an OpenAI API key (PAN-8474). */
  usesOpenAiKey: (harness: RuntimeName, model: string | undefined) => Promise<boolean>;
}

export interface SignInContext {
  deps: CodingAgentDeps;
  config: ReadinessConfig;
  force: boolean;
  /** This harness is the default model's harness. */
  isDefault: boolean;
  /** Provider name of the default model, or null when unknown. */
  defaultProvider: string | null;
  /** The default model itself; absent when the caller names only a provider. */
  defaultModel?: string;
}

export interface SignInResult {
  ok: boolean;
  detail: string;
  commands: string[];
  hint: string | null;
}

export interface CodingAgentSetup {
  harness: RuntimeName;
  prerequisiteId: string;
  label: string;
  shortLabel: string;
  /** Resolves null when sign-in cannot be checked (reported as 'unchecked'). */
  signIn?: (ctx: SignInContext) => Promise<SignInResult | null>;
}

function providerDisplayName(provider: string): string {
  return (PROVIDERS as Record<string, { displayName: string } | undefined>)[provider]?.displayName ?? provider;
}

const OPENAI_KEY_SET: SignInResult = { ok: true, detail: 'OpenAI API key set', commands: [], hint: null };

async function piSignIn(ctx: SignInContext): Promise<SignInResult | null> {
  // Pi serves many providers; only the default model's provider is knowable (D1).
  if (!ctx.isDefault || !ctx.defaultProvider) return null;
  const provider = ctx.defaultProvider;
  if (provider === 'openai') {
    const ok = (await ctx.deps.piCodexAuth()).status === 'ok';
    if (!ok && await ctx.deps.usesOpenAiKey('pi', ctx.defaultModel)) return OPENAI_KEY_SET;
    return { ok, detail: ok ? 'Signed in to OpenAI' : 'Not signed in to OpenAI', commands: ['pi auth login openai-codex'], hint: null };
  }
  if (provider === 'ollama') {
    return { ok: true, detail: 'Local Ollama model, no sign-in needed', commands: [], hint: null };
  }
  const name = providerDisplayName(provider);
  const key = (ctx.config.apiKeys as Record<string, unknown> | undefined)?.[provider];
  const ok = typeof key === 'string' && key.length > 0;
  return {
    ok,
    detail: ok ? `${name} API key set` : `No ${name} API key`,
    commands: [],
    hint: `Add your ${name} API key in Settings → Providers`,
  };
}

/** How the readiness row names the Antigravity method in use (PAN-6434 FR-4). */
const ANTIGRAVITY_METHOD_DETAIL: Readonly<Record<AntigravityAuthMethod, string>> = {
  'google-sign-in': 'Signed in with Google',
  'gemini-api-key': 'Gemini API key',
  'agent-platform': 'Agent Platform credentials',
};

/** Supported coding agents, in display and sign-in tiebreak order (PRD §4). */
export const CODING_AGENT_SETUP: readonly CodingAgentSetup[] = [
  {
    harness: 'claude-code',
    prerequisiteId: 'claude',
    label: 'Claude Code',
    shortLabel: 'Claude',
    signIn: async (ctx) => {
      const login = await ctx.deps.claudeLogin({ force: ctx.force });
      return { ok: login.ok, detail: login.detail, commands: ['claude', '/login'], hint: null };
    },
  },
  {
    harness: 'codex',
    prerequisiteId: 'codex',
    label: 'Codex',
    shortLabel: 'Codex',
    signIn: async (ctx) => {
      const auth = classifyNativeCodexAuth(await ctx.deps.readCodexAuth());
      // The launch goes on with a file that nobody can read, so this is no "not signed in" either (PAN-8316).
      if (auth.status === 'unknown') return null;
      const ok = auth.status === 'valid';
      if (!ok && await ctx.deps.usesOpenAiKey('codex', ctx.isDefault ? ctx.defaultModel : undefined)) return OPENAI_KEY_SET;
      // Only a ChatGPT sign-in has an access token that expires; an API key counts as signed in too.
      const signedIn = auth.expiresAt ? 'Signed in with ChatGPT' : 'Signed in';
      return { ok, detail: ok ? signedIn : 'Not signed in', commands: ['codex login'], hint: null };
    },
  },
  { harness: 'pi', prerequisiteId: 'pi', label: 'Pi', shortLabel: 'Pi', signIn: piSignIn },
  { harness: 'opencode', prerequisiteId: 'opencode', label: 'OpenCode', shortLabel: 'OpenCode' },
  { harness: 'kimi-code', prerequisiteId: 'kimi', label: 'Kimi Code', shortLabel: 'Kimi Code' },
  {
    harness: 'grok',
    prerequisiteId: 'grok',
    label: 'Grok Build',
    shortLabel: 'Grok Build',
    signIn: async (ctx) => {
      const status = await ctx.deps.readGrokSignIn();
      return {
        ok: status.signedIn,
        detail: status.signedIn ? 'Signed in' : `Not signed in (${status.reason === 'other-version' ? 'this CLI version needs its own grok login' : status.reason})`,
        commands: ['grok login'],
        hint: null,
      };
    },
  },
  {
    harness: 'antigravity',
    prerequisiteId: 'agy',
    label: 'Google Antigravity',
    shortLabel: 'Google Antigravity',
    signIn: async (ctx) => {
      const status = await ctx.deps.readAntigravityAuth();
      const detail = status.ready && status.method ? ANTIGRAVITY_METHOD_DETAIL[status.method] : 'No credentials';
      return { ok: status.ready, detail, commands: ['agy login'], hint: ANTIGRAVITY_AUTH_REQUIRED };
    },
  },
  { harness: 'prime-agent', prerequisiteId: 'prime-agent', label: 'Prime Agent', shortLabel: 'Prime Agent' },
];

/**
 * Whether this harness is signed in for a model of `provider`; null when Overdeck cannot tell.
 * Unlike the report above it names the conversation's own provider, not the default model's.
 */
export async function readCodingAgentSignIn(
  harness: RuntimeName,
  provider: string | null,
  deps: Partial<CodingAgentDeps> = {},
): Promise<SignInResult | null> {
  const resolved: CodingAgentDeps = { ...defaultDeps, ...deps };
  const setup = CODING_AGENT_SETUP.find((entry) => entry.harness === harness);
  return await setup?.signIn?.({ deps: resolved, config: resolved.loadConfig(), force: false, isDefault: true, defaultProvider: provider }) ?? null;
}

/**
 * The default model and the harness it resolves to by provider precedence
 * (Settings → Providers, else the built-in default). Pure; never throws
 * (D3: resolveHarness() throws on policy denials and missing binaries).
 */
export function resolveDefaultCodingAgent(
  config: Pick<NormalizedConfig, 'defaultConversationModel' | 'providerHarnesses'>,
): { defaultModel: string | null; defaultHarness: RuntimeName | null; defaultProvider: string | null } {
  const defaultModel = config.defaultConversationModel ?? null;
  if (!defaultModel) return { defaultModel: null, defaultHarness: null, defaultProvider: null };
  try {
    const provider = getProviderForModel(defaultModel).name;
    const harnesses = config.providerHarnesses as Partial<Record<string, RuntimeName>> | undefined;
    return { defaultModel, defaultHarness: harnesses?.[provider] ?? getBuiltInDefaultHarness(provider), defaultProvider: provider };
  } catch {
    return { defaultModel, defaultHarness: null, defaultProvider: null };
  }
}

/** Pure: the overall state and the sign-in harness (PRD §4 rules). */
export function classifyCodingAgents(input: {
  agents: CodingAgentStatus[];
  defaultModel: string | null;
  defaultHarness: RuntimeName | null;
}): CodingAgentsReport {
  const { agents, defaultModel, defaultHarness } = input;
  const installed = agents.filter((agent) => agent.installed);
  const state: CodingAgentsState = agents.some((agent) => agent.ready)
    ? 'ready'
    : installed.length > 0 ? 'needs-sign-in' : 'none-installed';
  const defaultAgent = agents.find((agent) => agent.harness === defaultHarness);
  let signInHarness: RuntimeName | null = null;
  if (defaultAgent?.installed) signInHarness = defaultAgent.harness;
  else if (state === 'needs-sign-in') signInHarness = installed[0]?.harness ?? null;
  return { state, defaultModel, defaultHarness, signInHarness, agents };
}

const defaultDeps: CodingAgentDeps = {
  loadConfig: () => loadConfigSync().config,
  isInstalled: async (prerequisiteId) => (await checkSystemPrerequisite(prerequisiteId)).found,
  claudeLogin: (options) => checkClaudeLogin(options),
  readCodexAuth: readCodexAuthFile,
  // PAN-8565: 1.x and 2.x each read only their own sign-in.
  readGrokSignIn: async () => readGrokSignIn(undefined, undefined, (await checkSystemPrerequisite('grok')).version),
  readAntigravityAuth: () => readAntigravityAuthStatus(),
  piCodexAuth: () => getPiCodexAuthStatus(),
  usesOpenAiKey: async (harness, model) => (await openAiRoute(model, harness)).kind === 'api-key',
};

async function agentStatus(
  setup: CodingAgentSetup,
  installed: boolean,
  ctx: SignInContext,
): Promise<CodingAgentStatus> {
  const base = { harness: setup.harness, label: setup.label, shortLabel: setup.shortLabel, prerequisiteId: setup.prerequisiteId, installed };
  const unchecked = (detail: string | null): CodingAgentStatus => ({
    ...base, signIn: 'unchecked', signInDetail: detail, signInCommands: [], signInHint: null, ready: installed,
  });
  if (!installed || !setup.signIn) return unchecked(null);
  let result: SignInResult | null;
  try {
    result = await setup.signIn(ctx);
  } catch {
    return unchecked('Sign-in could not be checked');
  }
  if (!result) return unchecked(null);
  return {
    ...base,
    signIn: result.ok ? 'ok' : 'missing',
    signInDetail: result.detail,
    signInCommands: result.ok ? [] : result.commands,
    signInHint: result.ok ? null : result.hint,
    ready: result.ok,
  };
}

/**
 * Report every supported coding agent's readiness. `options.checks` (the
 * catalog report the caller already has) supplies installed state without a
 * second probe; `force` re-runs the Claude login probe; `only` leaves out every other agent.
 */
export async function checkCodingAgents(
  options: { force?: boolean; checks?: readonly PrerequisiteCheck[]; only?: readonly RuntimeName[] } = {},
  deps: Partial<CodingAgentDeps> = {},
): Promise<CodingAgentsReport> {
  const resolved: CodingAgentDeps = { ...defaultDeps, ...deps };
  const config = resolved.loadConfig();
  const { defaultModel, defaultHarness, defaultProvider } = resolveDefaultCodingAgent(config);
  const found = new Map((options.checks ?? []).map((check) => [check.id, check.found]));

  const setups = CODING_AGENT_SETUP.filter(({ harness }) => options.only?.includes(harness) ?? true);
  const agents = await Promise.all(setups.map(async (setup) => {
    const installed = found.get(setup.prerequisiteId) ?? await resolved.isInstalled(setup.prerequisiteId);
    return agentStatus(setup, installed, {
      deps: resolved,
      config,
      force: options.force ?? false,
      isDefault: setup.harness === defaultHarness,
      defaultProvider,
      defaultModel: defaultModel ?? undefined,
    });
  }));

  return classifyCodingAgents({ agents, defaultModel, defaultHarness });
}
