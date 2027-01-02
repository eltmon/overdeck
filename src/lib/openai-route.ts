/**
 * How an OpenAI model signs in (PAN-8474 D-10). Every reader asks `openAiRoute`, so pickers, launches
 * and the readiness check agree.
 *
 * Order: the ChatGPT sign-in of Codex, then an API key, then nothing. A key is billed by use, so a
 * sign-in that lapses never leads to it: the key counts only when there is no ChatGPT sign-in at all,
 * neither in Codex nor in the tool itself. A tool whose own login works runs on that login when Codex
 * is not signed in (PAN-8535). The one exception is a model that ChatGPT no longer serves,
 * and its name in the pickers says what it costs. A model that only a subscription serves never takes the key.
 *
 * A key never goes into a log or an error from here.
 */
import { loadConfigSync } from './config-yaml.js';
import { getOhmypiCodexAuthStatus } from './ohmypi-codex-auth.js';
import { getOpenAIAuthStatus, readCodexAuthApiKey } from './openai-auth.js';
import { API_KEY_ONLY_OPENAI_MODELS, SUBSCRIPTION_ONLY_OPENAI_MODELS } from './openai-auth-models.js';
import { getPiCodexAuthStatus } from './pi-codex-auth.js';
import { readPrimeAgentAuthKeys } from './runtimes/storage/prime-agent.js';
import type { RuntimeName } from './runtimes/types.js';

export type OpenAiRoute =
  | { kind: 'chatgpt' }
  /** Codex is not signed in, and the tool's own ChatGPT login works. */
  | { kind: 'own-login' }
  | { kind: 'api-key'; key: string }
  /**
   * `keyWithheld`: there is a key, but also a ChatGPT sign-in that does not work now.
   * `lapsed`: the same, and no key was found here; Prime Agent can hold one of its own.
   */
  | { kind: 'none'; keyWithheld?: true; lapsed?: true };

/** The tools that keep a ChatGPT login of their own. An expired access token is renewed, as at a launch. */
const OWN_CHATGPT_LOGIN: Partial<Record<RuntimeName, () => Promise<{ status: string }>>> = {
  pi: () => getPiCodexAuthStatus({ refreshIfExpired: true }),
  ohmypi: () => getOhmypiCodexAuthStatus({ refreshIfExpired: true }),
  // Only the entry is read, never a token: a dead login fails inside Prime Agent, without costs.
  'prime-agent': async () => ({ status: (await readPrimeAgentAuthKeys()).has('openai-codex') ? 'ok' : 'missing' }),
};

/** Settings, then the dashboard's environment, then Codex's auth.json. */
async function findOpenAiKey(): Promise<string | null> {
  return loadConfigSync().config.apiKeys.openai?.trim()
    || process.env.OPENAI_API_KEY?.trim()
    || await readCodexAuthApiKey();
}

/**
 * Without a model the answer is the one for a model that both sign-ins serve. A caller that also needs
 * the status of the tool's own login passes `readOwnLogin`, so the login is read, and renewed, once.
 */
export async function openAiRoute(
  model: string | undefined,
  harness?: RuntimeName,
  readOwnLogin = harness && OWN_CHATGPT_LOGIN[harness],
): Promise<OpenAiRoute> {
  const { loggedIn, accessTokenExpiresAt } = await getOpenAIAuthStatus();
  const signedIn: OpenAiRoute = loggedIn ? { kind: 'chatgpt' } : { kind: 'none' };
  const needsKey = model !== undefined && API_KEY_ONLY_OPENAI_MODELS.has(model);
  if (loggedIn && !needsKey) return signedIn;
  const ownLogin = needsKey ? undefined : readOwnLogin;
  const own = ownLogin ? (await ownLogin()).status : 'missing';
  if (own === 'ok') return { kind: 'own-login' };
  if (model && SUBSCRIPTION_ONLY_OPENAI_MODELS.has(model)) return signedIn;

  // Codex counts as signed in only with a refresh token; without one a ChatGPT token is a sign-in that lapses.
  const lapsed = !needsKey && (typeof accessTokenExpiresAt === 'number' || own !== 'missing');
  const key = await findOpenAiKey();
  if (!key) return lapsed && !loggedIn ? { kind: 'none', lapsed: true } : signedIn;
  if (lapsed) return { kind: 'none', keyWithheld: true };
  return { kind: 'api-key', key };
}

/** The key for the agent's own Codex home (`initCodexHome`); undefined when Codex uses the ChatGPT sign-in. */
export async function codexApiKey(model: string | undefined): Promise<string | undefined> {
  const route = await openAiRoute(model, 'codex');
  return route.kind === 'api-key' ? route.key : undefined;
}
