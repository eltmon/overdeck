/**
 * What a conversation still needs before it can start (PAN-8169), and the one line that says it.
 *
 * The order is: coding agent, tools, terminal backend, API key, sign-in. Whatever Overdeck can
 * install starts at once, together, when it may install unasked and the link is not metered.
 *
 * Only a certain gap holds a conversation: a program that is not there or does not start, a clear signed-out answer, a
 * missing API key. A probe that fails, hangs or answers something else lets it start, because the
 * launch then says what is wrong. No line names a tool or a command that the user did not choose.
 */
import {
  getHarnessBehavior,
  isSettingsPlaceId,
  settingsPathText,
  type ConversationStartWait,
  type StartWaitAction,
} from '@overdeck/contracts';

import { buildSpawnEnvForModel, ChatGptSignInMissingError, getProviderEnvForModel, ProviderKeyMissingError } from '../agents/provider-env.js';
import { isClaudeSignedIn, readClaudeStatus, type SessionFolder } from '../claude-code/sign-in-status.js';
import { CODING_AGENT_SETUP, readCodingAgentSignIn } from '../coding-agent-readiness.js';
import { classifyNativeCodexAuth } from '../codex-auth.js';
import { installedHarnessProgram } from '../coding-agent-install.js';
import { loadConfigSync } from '../config-yaml.js';
import { readCodexAuthFile } from '../diagnostics/harness.js';
import { checkHostBackend, forgetClaudeLogin } from '../first-run-checks.js';
import { configuredHarnessBinaryPath, harnessBinaryName, resolveHarnessBinary } from '../harness-binary.js';
import { CLAUDE_CODE_OPENAI_KEY_REASON } from '../harness-policy.js';
import { isLowData } from '../network/data-mode.js';
import { getOhmypiCodexAuthStatus } from '../ohmypi-codex-auth.js';
import { openAiRoute } from '../openai-route.js';
import { getPiCodexAuthStatus } from '../pi-codex-auth.js';
import { getProviderForModel, PROVIDERS } from '../providers.js';
import type { RuntimeName } from '../runtimes/types.js';
import {
  automaticInstallAllowed,
  SETUP_INSTALL_TARGETS,
  setupInstallMissing,
  type SetupInstaller,
  type SetupInstallTarget,
} from '../setup-installer.js';
import { UNCHECKED_DELIVERY } from './kept-start.js';
import { explainStartFailure, type StartFailure } from './start-failure.js';
import { herdrSessionName } from '../terminal-backends/select.js';

/** What the check needs to know about a conversation. */
export interface StartReadinessSubject extends SessionFolder {
  readonly harness: RuntimeName | null;
  readonly model: string | null;
}

/**
 * A gap only the user can close. `harness`: whose sign-in it is, when it is not the conversation's own. `line`: what
 * to say instead of the usual line.
 * `unavailable-sign-in`: the agent needs a sign-in that no window of Overdeck can give it (PAN-8248).
 */
export type CredentialGap =
  | { kind: 'sign-in'; harness?: RuntimeName; line?: string }
  | { kind: 'unavailable-sign-in' }
  | { kind: 'key'; provider: string };

export interface StartReadinessDeps {
  readonly installer: Pick<SetupInstaller, 'report' | 'start'>;
  readonly automaticInstallAllowed: () => boolean;
  readonly isLowData: () => boolean;
  readonly now: () => number;
  readonly agentInstalled: (harness: RuntimeName) => Promise<boolean>;
  /** The program path that the user set for this agent. Overdeck then looks nowhere else. */
  readonly configuredPath: (harness: RuntimeName) => string | undefined;
  /** The tools of the first start are all there. */
  readonly toolsInstalled: () => Promise<boolean>;
  readonly backendAvailable: () => Promise<boolean>;
  /** The API key or the sign-in without which the launch refuses the model's provider. */
  readonly providerGap: (harness: RuntimeName, model: string) => Promise<CredentialGap | null>;
  /** Null: signed in, or nobody can tell. */
  readonly signInGap: (harness: RuntimeName, model: string | null, folder: SessionFolder) => Promise<CredentialGap | null>;
}

export type StartReadiness = { ready: true } | { ready: false; wait: ConversationStartWait };

/** A probe that takes longer holds nothing. */
const PROBE_LIMIT_MS = 10_000;
const LONG_INSTALL_MS = 2 * 60_000;
/** A finished set-up whose result is gone again after this time is done once more, not called failed. */
const REPAIR_AFTER_MS = 5 * 60_000;

interface HarnessStart {
  /** The launch puts the provider's key or sign-in into the agent's environment, and fails without it. */
  readonly needsProviderEnv: boolean;
  /** Absent: no way to ask this agent whether it is signed in. */
  readonly signInGap?: (model: string | null, folder: SessionFolder) => Promise<CredentialGap | null>;
}

const SIGN_IN: CredentialGap = { kind: 'sign-in' };
/** PAN-8474: there is an OpenAI API key, and Claude Code cannot use it. */
const KEY_NEEDS_OTHER_AGENT =
  'Claude Code needs a ChatGPT sign-in for this model. Your OpenAI API key works with Codex, Pi, Oh My Pi and Prime Agent';

const providerOf = (model: string | null): string | null => (model ? getProviderForModel(model).name : null);

/** `claude auth status` prints JSON with both answers. It is asked for the folder, because a project can sign in. */
async function claudeSignInGap(model: string | null, folder: SessionFolder): Promise<CredentialGap | null> {
  const binary = await resolveHarnessBinary('claude-code');
  if (!binary) return null;
  const env = model ? await buildSpawnEnvForModel(model) : process.env;
  // Only a certain no counts.
  if (isClaudeSignedIn(await readClaudeStatus(binary, folder, env)) === false) return SIGN_IN;
  forgetClaudeLogin();
  return null;
}

/** An OpenAI API key that this launch uses counts as signed in (PAN-8474). */
const usesOpenAiKey = async (model: string | null, harness: RuntimeName): Promise<boolean> =>
  (await openAiRoute(model ?? undefined, harness)).kind === 'api-key';

async function codexSignInGap(model: string | null): Promise<CredentialGap | null> {
  const { status } = classifyNativeCodexAuth(await readCodexAuthFile());
  if (status !== 'missing' && status !== 'expired') return null;
  return await usesOpenAiKey(model, 'codex') ? null : SIGN_IN;
}

async function grokSignInGap(): Promise<CredentialGap | null> {
  return (await readCodingAgentSignIn('grok', null))?.ok === false ? SIGN_IN : null;
}

async function antigravitySignInGap(): Promise<CredentialGap | null> {
  if ((await readCodingAgentSignIn('antigravity', null))?.ok !== false) return null;
  // The user chose the credential in the settings; signing in with Google does not replace a missing key.
  const { antigravityAuth } = loadConfigSync().config;
  if (antigravityAuth === 'api-key') return { kind: 'key', provider: 'google' };
  return antigravityAuth === 'agent-platform' ? null : SIGN_IN;
}

/** PAN-8535: one read of a tool's own login answers both the route and the gap. */
function readOnce<T>(read: () => Promise<T>): () => Promise<T> {
  let answer: Promise<T> | undefined;
  return () => (answer ??= read());
}

/** A start with the API key or on the tool's own login has no sign-in gap. */
async function needsNoSignIn(model: string | null, harness: RuntimeName, ownLogin: () => Promise<{ status: string }>): Promise<boolean> {
  const { kind } = await openAiRoute(model ?? undefined, harness, ownLogin);
  return kind === 'api-key' || kind === 'own-login';
}

async function piSignInGap(model: string | null): Promise<CredentialGap | null> {
  // A token that Pi can renew is no gap.
  const piCodexAuth = readOnce(() => getPiCodexAuthStatus({ refreshIfExpired: true }));
  if (providerOf(model) === 'openai' && await needsNoSignIn(model, 'pi', piCodexAuth)) return null;
  const signIn = await readCodingAgentSignIn('pi', providerOf(model), { piCodexAuth });
  // Without a sign-in command the reader looked for an API key, which `providerGap` decides.
  return signIn && !signIn.ok && signIn.commands.length > 0 ? SIGN_IN : null;
}

/** Oh My Pi keeps its own ChatGPT sign-in, and the launch refuses an OpenAI model without it or an API key. */
async function ohmypiSignInGap(model: string | null): Promise<CredentialGap | null> {
  if (providerOf(model) !== 'openai') return null;
  const ownLogin = readOnce(() => getOhmypiCodexAuthStatus({ refreshIfExpired: true }));
  if (await needsNoSignIn(model, 'ohmypi', ownLogin)) return null;
  const { status } = await ownLogin();
  return status === 'missing' || status === 'expired' ? { kind: 'unavailable-sign-in' } : null;
}

const HARNESS_START: Readonly<Record<RuntimeName, HarnessStart>> = {
  'claude-code': { needsProviderEnv: true, signInGap: claudeSignInGap },
  codex: { needsProviderEnv: true, signInGap: codexSignInGap },
  pi: { needsProviderEnv: true, signInGap: piSignInGap },
  ohmypi: { needsProviderEnv: true, signInGap: ohmypiSignInGap },
  'kimi-code': { needsProviderEnv: true },
  muse: { needsProviderEnv: true },
  grok: { needsProviderEnv: false, signInGap: grokSignInGap },
  antigravity: { needsProviderEnv: false, signInGap: antigravitySignInGap },
  opencode: { needsProviderEnv: false },
  acp: { needsProviderEnv: false },
  'prime-agent': { needsProviderEnv: false },
};

async function launchProviderGap(harness: RuntimeName, model: string): Promise<CredentialGap | null> {
  if (!HARNESS_START[harness].needsProviderEnv) return null;
  try {
    await getProviderEnvForModel(model, harness);
    return null;
  } catch (error) {
    if (error instanceof ProviderKeyMissingError) return { kind: 'key', provider: error.provider };
    if (error instanceof ChatGptSignInMissingError) {
      return { kind: 'sign-in', harness: 'codex', ...(error.message === CLAUDE_CODE_OPENAI_KEY_REASON ? { line: KEY_NEEDS_OTHER_AGENT } : {}) };
    }
    throw error;
  }
}

/** This host's probes; the caller brings the installer that the pages poll too. */
export function hostStartReadinessDeps(installer: StartReadinessDeps['installer']): StartReadinessDeps {
  return {
    installer,
    automaticInstallAllowed: () =>
      automaticInstallAllowed({ session: herdrSessionName(), uid: process.getuid?.(), env: process.env }),
    isLowData,
    now: Date.now,
    agentInstalled: async (harness) => (await installedHarnessProgram(harness)) !== null,
    configuredPath: configuredHarnessBinaryPath,
    toolsInstalled: async () => (await setupInstallMissing('tools')) === null,
    backendAvailable: async () => (await checkHostBackend({ force: true })).available,
    providerGap: launchProviderGap,
    signInGap: async (harness, model, folder) => await HARNESS_START[harness].signInGap?.(model, folder) ?? null,
  };
}

/** The program behind a harness: its catalog id, and the names the user knows. */
function programOf(harness: RuntimeName): { id: string; label: string; shortLabel: string } {
  const id = harnessBinaryName(harness);
  const setup = CODING_AGENT_SETUP.find((entry) => entry.prerequisiteId === id);
  const { displayName } = getHarnessBehavior(harness);
  return { id, label: setup?.label ?? displayName, shortLabel: setup?.shortLabel ?? displayName };
}

/** Who chose Gemini may not know the name of Google's program, so these lines say what it is (PAN-8321). */
const GOOGLE_LINES = {
  installing: "Installing Google Antigravity, about 2 minutes. It is Google's program.",
  notInstalled: "Google Antigravity is not installed yet. It is Google's program, and Overdeck installs it for you.",
  signIn: "Google Antigravity is Google's program. Your message goes out as soon as you are signed in with your Google account.",
};

const wait = (state: ConversationStartWait['state'], line: string, action: StartWaitAction | null = null): ConversationStartWait =>
  ({ state, line, action });
const RETRY: StartWaitAction = { kind: 'retry' };

/** Nothing is missing, and the conversation launches now. */
export function startingWait(harness: RuntimeName | null): ConversationStartWait {
  return wait('starting', `Starting ${programOf(harness ?? 'claude-code').label}`);
}

/** Why the last try failed, although nothing was missing. */
export function startFailure(harness: RuntimeName | null, spawnError: string | null): StartFailure {
  return explainStartFailure(programOf(harness ?? 'claude-code').label, spawnError);
}

export function startFailedWait(harness: RuntimeName | null, spawnError: string | null): ConversationStartWait {
  return wait('failed', startFailure(harness, spawnError).line, RETRY);
}

/** Nobody knows yet which account the message goes to (PAN-8316). Nothing was checked or installed. */
export function accountWait(): ConversationStartWait {
  return wait('needs-you', 'Which account do you have?', { kind: 'account' });
}

export function uncheckedDeliveryWait(): ConversationStartWait {
  return wait('failed', UNCHECKED_DELIVERY, RETRY);
}

function credentialWait(harness: RuntimeName, gap: CredentialGap): ConversationStartWait {
  if (gap.kind === 'sign-in') {
    const { id, shortLabel } = programOf(harness);
    const google = harness === 'antigravity';
    return wait('needs-you', google ? GOOGLE_LINES.signIn : gap.line ?? 'Your message goes out as soon as you are signed in', {
      kind: 'sign-in', terminal: id, label: google ? 'Sign in with Google' : `Sign in to ${shortLabel}`,
    });
  }
  if (gap.kind === 'unavailable-sign-in') {
    return wait('needs-you', `${programOf(harness).label} has no ChatGPT sign-in that works. Sign in with /login inside ${programOf(harness).label}, or use another coding agent for this model`);
  }
  const place = `provider-${gap.provider}`;
  const name = (PROVIDERS as Record<string, { displayName: string } | undefined>)[gap.provider]?.displayName ?? gap.provider;
  return wait('needs-you', `${name} needs an API key`, {
    kind: 'settings', path: settingsPathText(isSettingsPlaceId(place) ? place : 'providers'),
  });
}

type InstallProgress =
  | { state: 'running'; startedAt: number; bytes: number }
  | { state: 'offline' }
  /** Overdeck does not install it unasked. */
  | { state: 'held' }
  | { state: 'failed' };

/** Starts the install when that is allowed, and says where it stands. */
function advanceInstall(
  target: SetupInstallTarget,
  deps: StartReadinessDeps,
  options: { retry: boolean; repair: boolean },
): InstallProgress {
  let { block, job } = deps.installer.report().targets[target];
  if (block !== null) return { state: 'held' };
  const goneAgain = options.repair && job.state === 'succeeded' && deps.now() - Date.parse(job.finishedAt) > REPAIR_AFTER_MS;
  if (options.retry && job.state !== 'idle' && job.state !== 'running') {
    ({ block, job } = deps.installer.start(target, 'button'));
  } else if ((job.state === 'idle' || goneAgain) && deps.automaticInstallAllowed() && !deps.isLowData()) {
    ({ block, job } = deps.installer.start(target, 'boot'));
  }
  if (block !== null || job.state === 'idle') return { state: 'held' };
  if (job.state === 'running') return { state: 'running', startedAt: Date.parse(job.startedAt), bytes: job.missing?.bytes ?? 0 };
  if (job.state === 'waiting') return { state: job.reason === 'offline' ? 'offline' : 'held' };
  if (goneAgain) return { state: 'held' };
  // Also 'succeeded': the program is still missing, so for the user the install did not work.
  return { state: 'failed' };
}

function agentWait(harness: RuntimeName, deps: StartReadinessDeps, retry: boolean): ConversationStartWait {
  const { id, label } = programOf(harness);
  // An install would not help: Overdeck starts only the program at this path (PAN-8248).
  if (deps.configuredPath(harness)) return wait('needs-you', `The path to ${label} in your Overdeck configuration does not work`);
  const google = harness === 'antigravity';
  const notInstalled = (line = `${label} is not installed yet`) => wait('needs-you', line, { kind: 'tool', id });
  const target = SETUP_INSTALL_TARGETS.find((entry) => entry === id);
  if (!target) return notInstalled();
  const progress = advanceInstall(target, deps, { retry, repair: false });
  switch (progress.state) {
    case 'running':
      return wait('working', deps.now() - progress.startedAt < LONG_INSTALL_MS
        ? google ? GOOGLE_LINES.installing : `Installing ${label}, about 2 minutes`
        : `Still installing ${label}`);
    case 'offline':
      return wait('working', `Waiting for the internet to install ${label}`);
    case 'held':
      // Without a build for this machine Overdeck installs nothing, so the line does not promise it.
      return notInstalled(google && deps.installer.report().targets[target].block === null ? GOOGLE_LINES.notInstalled : undefined);
    case 'failed':
      return wait('failed', `${label} could not be installed`, RETRY);
  }
}

function setupWait(targets: readonly ('tools' | 'herdr')[], deps: StartReadinessDeps, retry: boolean): ConversationStartWait {
  const all = targets.map((target) => ({ target, progress: advanceInstall(target, deps, { retry, repair: true }) }));
  const first = (state: InstallProgress['state']) => all.find(({ progress }) => progress.state === state);
  if (first('failed')) return wait('failed', 'Overdeck could not finish its set-up', RETRY);
  const held = first('held');
  if (held) {
    return wait('needs-you', 'Overdeck is not set up yet', { kind: 'tool', id: held.target === 'herdr' ? 'herdr' : 'node' });
  }
  if (first('offline')) return wait('working', 'Waiting for the internet to set up Overdeck');
  const bytes = all.reduce((sum, { progress }) => sum + (progress.state === 'running' ? progress.bytes : 0), 0);
  return wait('working', bytes > 0
    ? `Setting up Overdeck, ${Math.max(1, Math.round(bytes / 1_000_000))} MB to download`
    : 'Setting up Overdeck');
}

/** The probe's answer, or `unclear` when it fails or takes too long. */
export async function askWithin<T>(probe: () => Promise<T>, unclear: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(unclear), PROBE_LIMIT_MS);
  });
  try {
    return await Promise.race([probe(), limit]);
  } catch {
    return unclear;
  } finally {
    clearTimeout(timer);
  }
}

/** While npm installs, a file can stand at the place of the program that is none yet (PAN-8132). */
async function agentReady(harness: RuntimeName, deps: StartReadinessDeps): Promise<boolean> {
  const target = SETUP_INSTALL_TARGETS.find((entry) => entry === harnessBinaryName(harness));
  if (target && deps.installer.report().targets[target].job.state === 'running') return false;
  return askWithin(() => deps.agentInstalled(harness), true);
}

/** The callers whose tools were complete once; nobody removes them while the dashboard runs. */
const toolsComplete = new WeakSet<StartReadinessDeps>();

async function toolsReady(deps: StartReadinessDeps): Promise<boolean> {
  if (toolsComplete.has(deps)) return true;
  const complete = await askWithin<boolean | null>(deps.toolsInstalled, null);
  if (complete) toolsComplete.add(deps);
  return complete !== false;
}

/**
 * `retry`: the user pressed Try again, so installs that failed or wait start again now.
 */
export async function checkStartReadiness(
  conv: StartReadinessSubject,
  deps: StartReadinessDeps,
  options: { retry?: boolean } = {},
): Promise<StartReadiness> {
  const harness = conv.harness ?? 'claude-code';
  const { model } = conv;
  const retry = options.retry === true;
  const [agent, tools, backend] = await Promise.all([
    agentReady(harness, deps),
    toolsReady(deps),
    askWithin(deps.backendAvailable, true),
  ]);

  // Both are asked before the first answer returns, so all installs run at the same time.
  const setupGaps = [...(tools ? [] : ['tools' as const]), ...(backend ? [] : ['herdr' as const])];
  const agentGap = agent ? null : agentWait(harness, deps, retry);
  const setupGap = setupGaps.length === 0 ? null : setupWait(setupGaps, deps, retry);
  const missing = agentGap ?? setupGap;
  if (missing) return { ready: false, wait: missing };

  const gap = (model ? await askWithin(() => deps.providerGap(harness, model), null) : null)
    ?? await askWithin(() => deps.signInGap(harness, model, conv), null);
  if (!gap) return { ready: true };
  const signInWith = gap.kind === 'sign-in' ? gap.harness ?? harness : harness;
  // The sign-in is a command of that agent, so the agent has to be there first.
  if (signInWith !== harness && !(await agentReady(signInWith, deps))) {
    return { ready: false, wait: agentWait(signInWith, deps, retry) };
  }
  return { ready: false, wait: credentialWait(signInWith, gap) };
}
