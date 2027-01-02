/**
 * How an OpenAI model signs in (PAN-8474 D-10). Every reader asks `openAiRoute`, so pickers, launches
 * and the readiness check agree.
 *
 * Order: the ChatGPT sign-in of Codex, then an API key, then nothing. Two cases take the key although
 * somebody is signed in: a model that ChatGPT no longer serves, and Pi or Oh My Pi when that tool's own
 * ChatGPT login is missing or expired. A model that only a subscription serves never takes the key.
 *
 * A key never goes into a log or an error from here.
 */
import { loadConfigSync } from './config-yaml.js';
import { getOhmypiCodexAuthStatus } from './ohmypi-codex-auth.js';
import { getOpenAIAuthStatus, readCodexAuthApiKey } from './openai-auth.js';
import { API_KEY_ONLY_OPENAI_MODELS, SUBSCRIPTION_ONLY_OPENAI_MODELS } from './openai-auth-models.js';
import { getPiCodexAuthStatus } from './pi-codex-auth.js';
import type { RuntimeName } from './runtimes/types.js';

export type OpenAiRoute = { kind: 'chatgpt' } | { kind: 'api-key'; key: string } | { kind: 'none' };

/** The tools that keep a ChatGPT login of their own. */
const OWN_CHATGPT_LOGIN: Partial<Record<RuntimeName, () => Promise<{ status: string }>>> = {
  pi: () => getPiCodexAuthStatus({ refreshIfExpired: true }),
  ohmypi: () => getOhmypiCodexAuthStatus({ refreshIfExpired: true }),
};

/** Settings, then the dashboard's environment, then Codex's auth.json. */
async function findOpenAiKey(): Promise<string | null> {
  return loadConfigSync().config.apiKeys.openai?.trim()
    || process.env.OPENAI_API_KEY?.trim()
    || await readCodexAuthApiKey();
}

/** Without a model the answer is the one for a model that both sign-ins serve. */
export async function openAiRoute(model: string | undefined, harness?: RuntimeName): Promise<OpenAiRoute> {
  const { loggedIn } = await getOpenAIAuthStatus();
  const signedIn: OpenAiRoute = loggedIn ? { kind: 'chatgpt' } : { kind: 'none' };
  if (model && SUBSCRIPTION_ONLY_OPENAI_MODELS.has(model)) return signedIn;

  const ownLogin = harness && OWN_CHATGPT_LOGIN[harness];
  if (loggedIn && !ownLogin && !(model && API_KEY_ONLY_OPENAI_MODELS.has(model))) return signedIn;
  const key = await findOpenAiKey();
  if (!key) return signedIn;
  if (loggedIn && ownLogin && !(model && API_KEY_ONLY_OPENAI_MODELS.has(model))) {
    const { status } = await ownLogin();
    if (status !== 'missing' && status !== 'expired') return signedIn;
  }
  return { kind: 'api-key', key };
}

/** The key for the agent's own Codex home (`initCodexHome`); undefined when Codex uses the ChatGPT sign-in. */
export async function codexApiKey(model: string | undefined): Promise<string | undefined> {
  const route = await openAiRoute(model, 'codex');
  return route.kind === 'api-key' ? route.key : undefined;
}
