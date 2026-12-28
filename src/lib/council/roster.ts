/**
 * Which models a council asks (PAN-7669): one for each maker, from what the operator has connected.
 *
 * A maker is the company that trained a model, whoever sells access to it, so it comes from the model id:
 * Claude through OpenRouter is Anthropic. No model id is written here. A maker is spoken for by the strongest
 * model that the operator's roles and workhorses name, else by its provider's own top slot in `PROVIDERS`.
 */
import { Effect } from 'effect';

import { readAntigravityAuthStatus } from '../antigravity-auth.js';
import { getClaudeAuthStatus } from '../claude-auth.js';
import { loadConfigSync } from '../config-yaml.js';
import { derefWorkhorse } from '../config-yaml/roles.js';
import { PARENT_MODEL_REF, type NormalizedConfig } from '../config-yaml/schema.js';
import { CONFIGURABLE_PROVIDERS, CONFIGURABLE_PROVIDER_SET } from '../configurable-providers.js';
import { resolveHarness as resolveHarnessForModel } from '../harness-resolve.js';
import { MODEL_CAPABILITIES } from '../model-capabilities.js';
import { capabilityClassOf } from '../model-capability-class.js';
import { getOpenAIAuthStatus } from '../openai-auth.js';
import { PROVIDERS, getProviderForModel, type ProviderConfig } from '../providers.js';
import type { RuntimeName } from '../runtimes/types.js';
import { MEMBER_LETTERS, type CouncilMember } from './home.js';

const MIN_MEMBERS = 2;
const MAX_MEMBERS = MEMBER_LETTERS.length;
const DEFAULT_MEMBERS = 3;

const MAKERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^claude/, 'Anthropic'],
  [/^(gpt|o\d)/, 'OpenAI'],
  [/^(gemini|gemma)/, 'Google'],
  [/^(k\d|kimi)/, 'Moonshot AI'],
  [/^minimax/, 'MiniMax'],
  [/^glm/, 'Z.AI'],
  [/^mimo/, 'Xiaomi'],
  [/^qwen/, 'Alibaba'],
  [/^grok/, 'xAI'],
  [/^(muse|llama)/, 'Meta'],
  [/^(mistral|codestral)/, 'Mistral AI'],
];

/** The company that trained `model`; for an unknown name its provider, else the id itself. */
export function makerOf(model: string): string {
  const name = model.toLowerCase().replace(/^ollama:/, '').replace(/^.*\//, '');
  const known = MAKERS.find(([pattern]) => pattern.test(name));
  if (known) return known[1];
  try {
    return getProviderForModel(model).displayName;
  } catch {
    return model;
  }
}

/** Providers that hold their sign-in in their own CLI: Overdeck has no key for them to look at. */
const CLI_SIGN_IN: ReadonlySet<string> = new Set(['meta', 'opencode', 'opencode-go', 'grok', 'ollama']);

export interface RosterDeps {
  config?: Pick<NormalizedConfig, 'enabledProviders' | 'apiKeys' | 'workhorses' | 'roles'>;
  claudeSignedIn?: () => Promise<boolean>;
  openaiSignedIn?: () => Promise<boolean>;
  googleReady?: () => Promise<boolean>;
  resolveHarness?: (input: { model: string }) => Promise<RuntimeName>;
}

export interface Roster {
  members: CouncilMember[];
  /** Makers, providers or models that were looked at and left out. */
  skipped: { name: string; reason: string }[];
  notices: string[];
}

async function claudeSignedIn(): Promise<boolean> {
  const status = await Effect.runPromise(getClaudeAuthStatus());
  return status.loggedIn || status.hasAnthropicApiKey;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function score(model: string): number {
  const skills = (MODEL_CAPABILITIES as Record<string, { skills: Record<string, number> } | undefined>)[model]?.skills;
  return (skills?.planning ?? 0) + (skills?.synthesis ?? 0);
}

/** The models that the roles, their sub-roles and the workhorses name, without the small ones. */
function modelsInSettings(config: NonNullable<RosterDeps['config']>): string[] {
  const refs = Object.values(config.workhorses ?? {});
  for (const role of Object.values(config.roles ?? {})) {
    refs.push(...(Array.isArray(role.model) ? role.model.map((entry) => entry.model) : [role.model]));
    for (const sub of Object.values(role.sub ?? {})) {
      if (sub.model) refs.push(sub.model);
    }
  }
  const models = refs.filter((ref) => ref && ref !== PARENT_MODEL_REF).map((ref) => derefWorkhorse(ref, config));
  return [...new Set<string>(models)].filter((model) => capabilityClassOf(model) !== 'small');
}

export async function resolveRoster(options: { models?: string[]; count?: number } = {}, deps: RosterDeps = {}): Promise<Roster> {
  const { models, count } = options;
  const asked = models?.length ?? count ?? DEFAULT_MEMBERS;
  if (models && count !== undefined) throw new Error('Use --models or --count, not both.');
  if (!Number.isInteger(asked) || asked < MIN_MEMBERS || asked > MAX_MEMBERS) {
    throw new Error(`A council has ${MIN_MEMBERS} to ${MAX_MEMBERS} members; ${models ? `--models names ${asked}` : `--count is ${asked}`}.`);
  }

  const config = deps.config ?? loadConfigSync().config;
  const resolveHarness = deps.resolveHarness ?? resolveHarnessForModel;
  const refusals = new Map<string, Promise<string | null>>();
  /** Why the provider is not connected, or null. Reads config and sign-in state; starts nothing. */
  const refusalOf = (provider: ProviderConfig): Promise<string | null> => {
    const check = async (): Promise<string | null> => {
      if (CONFIGURABLE_PROVIDER_SET.has(provider.name) && !(config.enabledProviders as ReadonlySet<string>).has(provider.name)) {
        return `${provider.displayName} is turned off in Settings → Providers`;
      }
      if (CLI_SIGN_IN.has(provider.name)) return null;
      if (provider.name === 'anthropic') {
        return await (deps.claudeSignedIn ?? claudeSignedIn)() ? null : 'Claude Code is not signed in';
      }
      if (provider.name === 'google') {
        const ready = await (deps.googleReady ?? (async () => (await readAntigravityAuthStatus()).ready))();
        return ready ? null : 'Antigravity, which runs Gemini, is not signed in';
      }
      if ((config.apiKeys as Record<string, string | undefined>)[provider.name]) return null;
      if (provider.name === 'openai') {
        const signedIn = await (deps.openaiSignedIn ?? (async () => (await getOpenAIAuthStatus()).loggedIn))();
        return signedIn ? null : 'OpenAI is not signed in and has no API key';
      }
      return `${provider.displayName} has no API key`;
    };
    const known = refusals.get(provider.name) ?? check();
    refusals.set(provider.name, known);
    return known;
  };
  const modelRefusal = async (model: string): Promise<string | null> => {
    try {
      return await refusalOf(getProviderForModel(model));
    } catch (error) {
      return message(error);
    }
  };

  if (models) {
    const members: CouncilMember[] = [];
    for (const [index, model] of models.entries()) {
      const refusal = await modelRefusal(model);
      if (refusal) throw new Error(`${model} cannot join the council: ${refusal}`);
      const harness = await resolveHarness({ model }).catch((error: unknown) => {
        throw new Error(`${model} cannot join the council: ${message(error)}`);
      });
      members.push({ letter: MEMBER_LETTERS[index]!, model, maker: makerOf(model), harness, reason: 'named with --models' });
    }
    const makers = members.map((member) => member.maker);
    const shared = [...new Set(makers.filter((maker, index) => makers.indexOf(maker) !== index))];
    return { members, skipped: [], notices: shared.map((maker) => `More than one member is made by ${maker}; they may share its blind spots.`) };
  }

  const skipped: Roster['skipped'] = [];
  const best = new Map<string, { model: string; named: boolean; score: number; reason: string }>();
  const offer = (model: string, named: boolean, reason: string): void => {
    const maker = makerOf(model);
    const current = best.get(maker);
    if (!current || score(model) > current.score) best.set(maker, { model, named, score: score(model), reason });
  };

  const providersInSettings = new Set<string>();
  for (const model of modelsInSettings(config)) {
    const refusal = await modelRefusal(model);
    if (refusal) {
      skipped.push({ name: model, reason: refusal });
      continue;
    }
    providersInSettings.add(getProviderForModel(model).name);
    offer(model, true, `the strongest ${makerOf(model)} model in your settings`);
  }

  const makersInSettings = new Set(best.keys());
  for (const name of CONFIGURABLE_PROVIDERS) {
    const provider = PROVIDERS[name];
    if (await refusalOf(provider)) continue;
    const top = provider.tierModels?.opus;
    if (!top) {
      if (!providersInSettings.has(name)) skipped.push({ name: provider.displayName, reason: 'no model known; name one with --models' });
    } else if (!makersInSettings.has(makerOf(top))) {
      offer(top, false, `your settings name no ${makerOf(top)} model, so this is the top model of ${provider.displayName}`);
    }
  }

  // Sorting is stable: makers that tie stay in the order of the settings, then of CONFIGURABLE_PROVIDERS.
  const order = [...best].sort(([, a], [, b]) => Number(b.named) - Number(a.named) || b.score - a.score);
  const members: CouncilMember[] = [];
  for (const [maker, { model, reason }] of order) {
    if (members.length === asked) break;
    try {
      const harness = await resolveHarness({ model });
      members.push({ letter: MEMBER_LETTERS[members.length]!, model, maker, harness, reason });
    } catch (error) {
      skipped.push({ name: `${maker} (${model})`, reason: message(error) });
    }
  }

  if (members.length === 0) {
    const reasons = skipped.map(({ name, reason }) => `\n  ${name}: ${reason}`).join('');
    throw new Error(`No connected model can join a council. Connect a provider in Settings → Providers.${reasons}`);
  }
  const notices: string[] = [];
  if (members.length === 1) {
    notices.push(`Only ${members[0]!.maker} is connected, so this council has one member and nothing to compare.`);
  } else if (members.length < asked) {
    const makers = members.map((member) => member.maker).join(', ');
    notices.push(`Only ${members.length} makers are connected (${makers}); the council goes on with ${members.length}.`);
  }
  return { members, skipped, notices };
}
