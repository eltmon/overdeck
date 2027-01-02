/**
 * How an OpenAI model signs in (PAN-8474 D-10). Every reader asks `openAiRoute`, so pickers, launches
 * and the readiness check agree.
 *
 * Order: the ChatGPT sign-in of Codex, then an API key, then nothing. A key is billed by use, so a
 * sign-in that lapses never leads to it: the key counts only when there is no ChatGPT sign-in at all,
 * neither in Codex nor in the tool itself. The one exception is a model that ChatGPT no longer serves,
 * and its name in the pickers says what it costs. A model that only a subscription serves never takes the key.
 *
 * A key never goes into a log or an error from here.
 */
import { loadConfigSync } from './config-yaml.js';
import { getOhmypiCodexAuthStatus } from './ohmypi-codex-auth.js';
import { getOpenAIAuthStatus, readCodexAuthApiKey } from './openai-auth.js';
import { API_KEY_ONLY_OPENAI_MODELS, SUBSCRIPTION_ONLY_OPENAI_MODELS } from './openai-auth-models.js';
import { getPiCodexAuthStatus } from './pi-codex-auth.js';
import type { RuntimeName } from './runtimes/types.js';

export type OpenAiRoute =
  | { kind: 'chatgpt' }
  | { kind: 'api-key'; key: string }
  /** `keyWithheld`: there is a key, but also a ChatGPT sign-in that does not work now. */
  | { kind: 'none'; keyWithheld?: true };

/** The tools that keep a ChatGPT login of their own. */
const OWN_CHATGPT_LOGIN: Partial<Record<RuntimeName, () => Promise<{ status: string }>>> = {
  pi: getPiCodexAuthStatus,
  ohmypi: getOhmypiCodexAuthStatus,
};

/** Settings, then the dashboard's environment, then Codex's auth.json. */
async function findOpenAiKey(): Promise<string | null> {
  return loadConfigSync().config.apiKeys.openai?.trim()
    || process.env.OPENAI_API_KEY?.trim()
    || await readCodexAuthApiKey();
}

/** Without a model the answer is the one for a model that both sign-ins serve. */
export async function openAiRoute(model: string | undefined, harness?: RuntimeName): Promise<OpenAiRoute> {
  const { loggedIn, accessTokenExpiresAt } = await getOpenAIAuthStatus();
  const signedIn: OpenAiRoute = loggedIn ? { kind: 'chatgpt' } : { kind: 'none' };
  if (model && SUBSCRIPTION_ONLY_OPENAI_MODELS.has(model)) return signedIn;
  const needsKey = model !== undefined && API_KEY_ONLY_OPENAI_MODELS.has(model);
  if (loggedIn && !needsKey) return signedIn;

  const key = await findOpenAiKey();
  if (!key) return signedIn;
  if (!needsKey) {
    // Codex counts as signed in only with a refresh token; without one a ChatGPT token is a sign-in that lapses.
    const lapsed = typeof accessTokenExpiresAt === 'number';
    const ownLogin = harness && OWN_CHATGPT_LOGIN[harness];
    if (lapsed || (ownLogin && (await ownLogin()).status !== 'missing')) return { kind: 'none', keyWithheld: true };
  }
  return { kind: 'api-key', key };
}

/** The key for the agent's own Codex home (`initCodexHome`); undefined when Codex uses the ChatGPT sign-in. */
export async function codexApiKey(model: string | undefined): Promise<string | undefined> {
  const route = await openAiRoute(model, 'codex');
  return route.kind === 'api-key' ? route.key : undefined;
}
