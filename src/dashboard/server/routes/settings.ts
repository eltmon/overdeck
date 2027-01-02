import { jsonResponse } from "../http-helpers.js";
/**
 * Settings route module — Effect HttpRouter.Layer (PAN-428 B15)
 *
 * Implements all /api/settings/* endpoints from the Express server:
 *   GET  /api/settings
 *   GET  /api/settings/available-models
 *   GET  /api/settings/optimal-defaults
 *   POST /api/settings/test-api-key
 *   POST /api/settings/validate-api-key
 *   PUT  /api/settings
 *   PUT  /api/settings/design-language
 */

import { join } from 'node:path';

import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';

import {
  loadSettingsApi,
  saveSettingsApi,
  saveDesignLanguage,
  validateSettingsApi,
  getOptimalDefaultsApi,
  getMiniMaxDefaultsApi,
  saveOpenRouterFavorites,
  getOpenRouterFavorites,
  updateProviderApiKey,
} from '../../../lib/settings-api.js';
import { getClaudeAuthStatus } from '../../../lib/claude-auth.js';
import { rawSecretReferences } from '../../../lib/config-yaml.js';
import { DESIGN_LANGUAGE_RULE, editedSecretMaskErrors, isDesignLanguage, isEditedSecretMask, maskSecret, maskSettingsSecrets, resolveSecretInput, unknownTrackerKeyErrors } from '@overdeck/contracts';
import { setUiTheme } from '../../../lib/ui-theme.js';
import { getCodexAuthPath, getOpenAIAuthStatus } from '../../../lib/openai-auth.js';
import { FsError } from '../../../lib/errors.js';
import { PROVIDERS, getKimiAnthropicBaseUrl, getProviderForModel, resolveKimiModelForEndpoint } from '../../../lib/providers.js';
import { xaiUnavailableModels } from '../../../lib/provider-health.js';
import { xaiNotAvailableReason } from '../../../lib/xai-model-access.js';
import { getDashScopeUpstreamBaseUrl } from '../../../lib/openai-compatible-proxy.js';
import { OpenRouterService, includeOpenRouterFavorites } from '../services/openrouter-service.js';
import { httpHandler } from './http-handler.js';
import { getProviderAuthMode, getProviderEnvForModel } from '../../../lib/agents.js';
import { buildHarnessPolicyDecisions, parseHarnessPolicyModels } from '../../../lib/harness-policy-decisions.js';
import { handoffAuthorHarnesses } from '../../../lib/conversations/transcript-adapter.js';
import {
  detectProviderEnvConflicts,
} from '../../../lib/claude-settings-overlay.js';
import { applySavedSettings } from '../services/settings-saved.js';
import { rejectUnauthorizedDashboardRequest, rejectUnsafeDashboardMutationRequest } from './dashboard-auth.js';
import { validateOrigin } from './origin-validation.js';
import { getConversationSearchStatus } from '../services/conversation-search-status.js';
import { servedPageAnswer } from '../services/page-status-wake.js';
import { conversationSearchReindexRouteLayer } from './conversation-search-reindex.js';
import { a2aAgentsRouteLayer } from './a2a-agents.js';
import { answerAvailableModels, settingsGatewayRouteLayer } from './settings-gateways.js';

// ─── Local helpers ────────────────────────────────────────────────────────────

// Read the request body as unknown JSON
const readJsonBody = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const text = yield* request.text;
  try {
    return text ? (JSON.parse(text) as unknown) : {};
  } catch {
    return {};
  }
});

/** Model ID to API model ID mapping */
export const MODEL_API_IDS: Record<string, { apiModel: string; endpoint?: string }> = {
  // OpenAI models: real OpenAI ids (identity map). Codex sign-in routes through CLIProxy; API key direct.
  'gpt-6.3-astra': { apiModel: 'gpt-6.3-astra' }, 'gpt-6.2-astra': { apiModel: 'gpt-6.2-astra' }, 'gpt-6.2-sol': { apiModel: 'gpt-6.2-sol' },
  'gpt-6-sol': { apiModel: 'gpt-6-sol' }, 'gpt-6-luna': { apiModel: 'gpt-6-luna' }, 'gpt-6.1-sol': { apiModel: 'gpt-6.1-sol' }, 'gpt-6.1-terra': { apiModel: 'gpt-6.1-terra' }, 'gpt-6-rosalind': { apiModel: 'gpt-6-rosalind' }, 'gpt-6-astra-law': { apiModel: 'gpt-6-astra-law' },
  'gpt-5.6-sol': { apiModel: 'gpt-5.6-sol' },
  'gpt-5.6-terra': { apiModel: 'gpt-5.6-terra' },
  'gpt-5.6-luna': { apiModel: 'gpt-5.6-luna' },
  // PAN-3388: long-context variants — the API only knows the base ids.
  'gpt-5.6-sol[372k]': { apiModel: 'gpt-5.6-sol' },
  'gpt-5.6-terra[372k]': { apiModel: 'gpt-5.6-terra' },
  'gpt-5.6-luna[372k]': { apiModel: 'gpt-5.6-luna' },
  'gpt-5.5-pro': { apiModel: 'gpt-5.5-pro' },
  'gpt-5.5': { apiModel: 'gpt-5.5' },
  'gpt-5.4-pro': { apiModel: 'gpt-5.4-pro' },
  'gpt-5.4': { apiModel: 'gpt-5.4' },
  'gpt-5.4-mini': { apiModel: 'gpt-5.4-mini' },
  'gpt-5.3-codex': { apiModel: 'gpt-5.3-codex' },
  'gpt-5.2': { apiModel: 'gpt-5.2' },
  'o3': { apiModel: 'o3' },
  'o4-mini': { apiModel: 'o4-mini' },
  'o3-deep-research': { apiModel: 'gpt-4o' },
  'gpt-4o': { apiModel: 'gpt-4o' },
  'gpt-4o-mini': { apiModel: 'gpt-4o-mini' },
  'o1': { apiModel: 'gpt-4o' },
  'o3-mini': { apiModel: 'gpt-4o-mini' },
  // Google models
  'gemini-3-pro-preview': { apiModel: 'gemini-3.1-pro-preview' },
  'gemini-3-flash-preview': { apiModel: 'gemini-3-flash-preview' },
  'gemini-2.5-pro': { apiModel: 'gemini-3.8-flash' },
  'gemini-2.5-flash': { apiModel: 'gemini-3.5-flash-lite' },
  // MiniMax models
  'minimax-m2.7': { apiModel: 'minimax-m2.7' },
  'minimax-m2.7-highspeed': { apiModel: 'minimax-m2.7-highspeed' },
  'MiniMax-M3': { apiModel: 'MiniMax-M3' }, 'MiniMax-M3.1-Flash': { apiModel: 'MiniMax-M3.1-Flash' },
  'MiniMax-M4': { apiModel: 'MiniMax-M4' }, 'MiniMax-M4-Highspeed': { apiModel: 'MiniMax-M4-Highspeed' },
  // Z.AI models
  'glm-5.4': { apiModel: 'glm-5.4' },
  'glm-5.2': { apiModel: 'glm-5.2' },
  'glm-5.1': { apiModel: 'glm-5.1' },
  'glm-4.7': { apiModel: 'glm-4.7' },
  'glm-4.7-flash': { apiModel: 'glm-4.7-flash' },
  // MiMo models
  'mimo-v2.6-pro': { apiModel: 'mimo-v2.6-pro' }, 'mimo-v2.6-flash': { apiModel: 'mimo-v2.6-flash' },
  'mimo-v2.6-pro-ultraspeed': { apiModel: 'mimo-v2.6-pro-ultraspeed' },
  // Nous Portal models
  'qwen/qwen3.6-plus': { apiModel: 'qwen/qwen3.6-plus' },
  // Alibaba DashScope models
  'qwen3-max': { apiModel: 'qwen3.7-max' },
  'qwen3-coder-plus': { apiModel: 'qwen3.7-plus' },
  'qwen3-plus': { apiModel: 'qwen3.8-flash' },
  'qwen3.7-max': { apiModel: 'qwen3.7-max' },
  'qwen3.8-max': { apiModel: 'qwen3.8-max' },
};

// ─── Route: GET /api/settings ─────────────────────────────────────────────────

const getSettingsRoute = HttpRouter.add(
  'GET',
  '/api/settings',
  httpHandler(Effect.try({
    // PAN-5695: provider API keys and tracker tokens leave masked; saves restore them.
    // PAN-5738: a $VAR reference in config.yaml shows as written, not as its resolved value.
    try: () => jsonResponse(maskSettingsSecrets(loadSettingsApi(), rawSecretReferences())),
    catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
  })),
);

// ─── Route: GET /api/settings/available-models ────────────────────────────────

const getAvailableModelsRoute = HttpRouter.add(
  'GET',
  '/api/settings/available-models',
  httpHandler(Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => Effect.tryPromise({
    try: () => answerAvailableModels(request.url),
    catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
  }))),
);

// ─── Route: GET /api/settings/optimal-defaults ───────────────────────────────

const getOptimalDefaultsRoute = HttpRouter.add(
  'GET',
  '/api/settings/optimal-defaults',
  httpHandler(Effect.try({
    try: () => jsonResponse(getOptimalDefaultsApi()),
    catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
  })),
);

// ─── Route: GET /api/settings/model-access ───────────────────────────────────
// PAN-8565: the beta models the saved xAI key does not offer, for the Settings pickers.

const getModelAccessRoute = HttpRouter.add(
  'GET',
  '/api/settings/model-access',
  httpHandler(Effect.tryPromise({
    try: async () => jsonResponse({ unavailable: await xaiUnavailableModels() }),
    catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
  })),
);

// ─── Route: GET /api/settings/minimax-defaults ───────────────────────────────

const getMiniMaxDefaultsRoute = HttpRouter.add(
  'GET',
  '/api/settings/minimax-defaults',
  httpHandler(Effect.try({
    try: () => jsonResponse(getMiniMaxDefaultsApi()),
    catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
  })),
);

// ─── Route: GET /api/settings/claude-auth ────────────────────────────────────

const getClaudeAuthRoute = HttpRouter.add(
  'GET',
  '/api/settings/claude-auth',
  httpHandler(Effect.gen(function* () {
    const status = yield* getClaudeAuthStatus();
    return jsonResponse(status);
  })),
);

// ─── Route: GET /api/settings/openai-auth ────────────────────────────────────

const getOpenAIAuthRoute = HttpRouter.add(
  'GET',
  '/api/settings/openai-auth',
  httpHandler(Effect.gen(function* () {
    const status = yield* Effect.tryPromise({
      try: () => getOpenAIAuthStatus(),
      catch: (cause) => new FsError({ path: getCodexAuthPath(), operation: 'getOpenAIAuthStatus', cause }),
    });
    return jsonResponse(status);
  })),
);

// ─── Route: POST /api/settings/test-api-key ──────────────────────────────────

const postTestApiKeyRoute = HttpRouter.add(
  'POST',
  '/api/settings/test-api-key',
  httpHandler(Effect.gen(function* () {
    const body = yield* readJsonBody;
    const { provider, apiKey: sentKey, model } = body as Record<string, string | undefined>;

    if (!provider || !sentKey) {
      return jsonResponse({ error: 'Provider and apiKey are required' }, { status: 400 });
    }
    // PAN-5695: the Settings page holds the masked key; test the stored one for that provider.
    const storedKeys = loadSettingsApi().api_keys as Partial<Record<string, string>>;
    const apiKey = resolveSecretInput(sentKey, Object.hasOwn(storedKeys, provider) ? storedKeys[provider] : undefined);
    if (!apiKey) {
      return jsonResponse({ error: 'Enter the whole API key to test it' }, { status: 400 });
    }

    // Test the API key by sending a minimal prompt. Errors are returned as
    // response data (success: false, error: '...') rather than HTTP errors,
    // since partial failures (wrong model, rate limits) are expected and useful.
    return yield* Effect.promise(async () => {
      let success = false;
      let error: string | null = null;
      let response: string | null = null;
      let latencyMs = 0;
      const testPrompt = 'What is 2+3? Reply with just the number.';
      const expectedAnswer = '5';
      const startTime = Date.now();

      switch (provider) {
        case 'openai': {
          const apiModel = model ? (MODEL_API_IDS[model]?.apiModel || 'gpt-4o-mini') : 'gpt-4o-mini';
          try {
            const resp = await fetch('https://api.openai.com/v1/chat/completions', {
              method: 'POST',
              headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({ model: apiModel, messages: [{ role: 'user', content: testPrompt }], max_tokens: 10 }),
            });
            latencyMs = Date.now() - startTime;
            if (resp.ok) {
              const data = await resp.json() as { choices?: Array<{ message?: { content?: string } }> };
              response = data.choices?.[0]?.message?.content?.trim() || '';
              success = response.includes(expectedAnswer);
              if (!success) error = `Model returned: ${response} (expected ${expectedAnswer})`;
            } else if (resp.status === 401) {
              error = 'Invalid API key';
            } else if (resp.status === 404) {
              error = `Model not found: ${apiModel}`;
            } else {
              error = `HTTP ${resp.status}: ${(await resp.text()).slice(0, 100)}`;
            }
          } catch (err) {
            error = `Network error: ${err instanceof Error ? err.message : String(err)}`;
          }
          break;
        }

        case 'google': {
          const apiModel = model ? (MODEL_API_IDS[model]?.apiModel || model) : 'gemini-3.5-flash-lite';
          try {
            const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${apiModel}:generateContent?key=${apiKey}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ contents: [{ parts: [{ text: testPrompt }] }], generationConfig: { maxOutputTokens: 10 } }),
            });
            latencyMs = Date.now() - startTime;
            if (resp.ok) {
              const data = await resp.json() as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
              response = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || '';
              success = response.includes(expectedAnswer);
              if (!success) error = `Model returned: ${response} (expected ${expectedAnswer})`;
            } else if (resp.status === 400 || resp.status === 403) {
              error = 'Invalid API key';
            } else if (resp.status === 404) {
              error = `Model not found: ${apiModel}`;
            } else {
              error = `HTTP ${resp.status}: ${(await resp.text()).slice(0, 100)}`;
            }
          } catch (err) {
            error = `Network error: ${err instanceof Error ? err.message : String(err)}`;
          }
          break;
        }

        case 'kimi': {
          const baseUrl = getKimiAnthropicBaseUrl(apiKey);
          const apiModel = resolveKimiModelForEndpoint('k3.1-pro', baseUrl);
          try {
            const resp = await fetch(`${baseUrl}/v1/messages`, {
              method: 'POST',
              headers: { 'Authorization': `Bearer ${apiKey}`, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
              body: JSON.stringify({ model: apiModel, messages: [{ role: 'user', content: testPrompt }], max_tokens: 10 }),
            });
            latencyMs = Date.now() - startTime;
            const responseText = await resp.text();
            if (resp.ok) {
              try {
                const data = JSON.parse(responseText) as { content?: Array<{ text?: string }> };
                response = data.content?.[0]?.text?.trim() || '';
                success = response.includes(expectedAnswer);
                if (!success) error = `Model returned: ${response} (expected ${expectedAnswer})`;
              } catch {
                error = `Kimi returned non-JSON response: ${responseText.slice(0, 100)}`;
              }
            } else if (resp.status === 401) {
              error = 'Invalid API key';
            } else if (resp.status === 404) {
              error = `Model not found: ${apiModel}`;
            } else {
              error = `HTTP ${resp.status}: ${responseText.slice(0, 100)}`;
            }
          } catch (err) {
            error = `Network error: ${err instanceof Error ? err.message : String(err)}`;
          }
          break;
        }

        case 'minimax': {
          const apiModel = model ? (MODEL_API_IDS[model]?.apiModel || 'MiniMax-M3.1-Flash') : 'MiniMax-M3.1-Flash';
          try {
            const resp = await fetch('https://api.minimax.io/anthropic/v1/messages', {
              method: 'POST',
              headers: { 'Authorization': `Bearer ${apiKey}`, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
              body: JSON.stringify({ model: apiModel, messages: [{ role: 'user', content: testPrompt }], max_tokens: 10 }),
            });
            latencyMs = Date.now() - startTime;
            const contentType = resp.headers.get('content-type');
            const location = resp.headers.get('location');
            const responseText = await resp.text();
            console.error('[settings:test-api-key:minimax]', JSON.stringify({
              status: resp.status,
              redirected: resp.redirected,
              url: resp.url,
              location,
              contentType,
              bodyPreview: responseText.slice(0, 300),
            }));
            if (resp.ok) {
              try {
                const data = JSON.parse(responseText) as { content?: Array<{ text?: string }>; usage?: unknown };
                console.error('[settings:test-api-key:minimax:parsed]', JSON.stringify({
                  hasContent: Array.isArray(data.content),
                  usageType: typeof data.usage,
                  keys: Object.keys(data),
                }));
                response = data.content?.[0]?.text?.trim() || '';
                success = response.includes(expectedAnswer);
                if (!success) error = `Model returned: ${response} (expected ${expectedAnswer})`;
              } catch (parseErr) {
                console.error('[settings:test-api-key:minimax:parse-error]', parseErr);
                error = `MiniMax returned non-JSON response: ${responseText.slice(0, 100)}`;
              }
            } else if (resp.status === 401) {
              error = 'Invalid API key';
            } else if (resp.status === 404) {
              error = `Model not found: ${apiModel}`;
            } else {
              error = `HTTP ${resp.status}: ${responseText.slice(0, 100)}`;
            }
          } catch (err) {
            console.error('[settings:test-api-key:minimax:request-error]', err);
            error = `Network error: ${err instanceof Error ? err.message : String(err)}`;
          }
          break;
        }

        case 'zai': {
          const apiModel = model ? (MODEL_API_IDS[model]?.apiModel || 'glm-5.4') : 'glm-5.4';
          try {
            const resp = await fetch('https://api.z.ai/api/anthropic/v1/messages', {
              method: 'POST',
              headers: { 'Authorization': `Bearer ${apiKey}`, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
              body: JSON.stringify({ model: apiModel, messages: [{ role: 'user', content: testPrompt }], max_tokens: 10 }),
            });
            latencyMs = Date.now() - startTime;
            const responseText = await resp.text();
            if (resp.ok) {
              try {
                const data = JSON.parse(responseText) as { content?: Array<{ text?: string }> };
                response = data.content?.[0]?.text?.trim() || '';
                success = response.includes(expectedAnswer);
                if (!success) error = `Model returned: ${response} (expected ${expectedAnswer})`;
              } catch {
                error = `Z.AI returned non-JSON response: ${responseText.slice(0, 100)}`;
              }
            } else if (resp.status === 401) {
              error = 'Invalid API key';
            } else if (resp.status === 404) {
              error = `Model not found: ${apiModel}`;
            } else {
              error = `HTTP ${resp.status}: ${responseText.slice(0, 100)}`;
            }
          } catch (err) {
            error = `Network error: ${err instanceof Error ? err.message : String(err)}`;
          }
          break;
        }

        case 'mimo': {
          const apiModel = model ? (MODEL_API_IDS[model]?.apiModel || 'mimo-v2.6-pro') : 'mimo-v2.6-pro';
          try {
            const resp = await fetch('https://token-plan-sgp.xiaomimimo.com/anthropic/v1/messages', {
              method: 'POST',
              headers: { 'Authorization': `Bearer ${apiKey}`, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
              body: JSON.stringify({ model: apiModel, messages: [{ role: 'user', content: testPrompt }], max_tokens: 128 }),
            });
            latencyMs = Date.now() - startTime;
            const responseText = await resp.text();
            if (resp.ok) {
              try {
                const data = JSON.parse(responseText) as { content?: Array<{ type?: string; text?: string }> };
                const textBlock = data.content?.find(b => b.type === 'text');
                response = textBlock?.text?.trim() || '';
                success = response.includes(expectedAnswer);
                if (!success) error = `Model returned: ${response} (expected ${expectedAnswer})`;
              } catch {
                error = `MiMo returned non-JSON response: ${responseText.slice(0, 100)}`;
              }
            } else if (resp.status === 401) {
              error = 'Invalid API key';
            } else if (resp.status === 404) {
              error = `Model not found: ${apiModel}`;
            } else {
              error = `HTTP ${resp.status}: ${responseText.slice(0, 100)}`;
            }
          } catch (err) {
            error = `Network error: ${err instanceof Error ? err.message : String(err)}`;
          }
          break;
        }

        case 'nous': {
          const apiModel = model ? (MODEL_API_IDS[model]?.apiModel || 'qwen/qwen3.6-plus') : 'qwen/qwen3.6-plus';
          try {
            const resp = await fetch('https://inference-api.nousresearch.com/v1/chat/completions', {
              method: 'POST',
              headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({ model: apiModel, messages: [{ role: 'user', content: testPrompt }], max_tokens: 10 }),
            });
            latencyMs = Date.now() - startTime;
            const responseText = await resp.text();
            if (resp.ok) {
              try {
                const data = JSON.parse(responseText) as { choices?: Array<{ message?: { content?: string | null } }> };
                response = data.choices?.[0]?.message?.content?.trim() || '';
                success = response.includes(expectedAnswer);
                if (!success) error = `Model returned: ${response} (expected ${expectedAnswer})`;
              } catch {
                error = `Nous Portal returned non-JSON response: ${responseText.slice(0, 100)}`;
              }
            } else if (resp.status === 401) {
              error = 'Invalid API key';
            } else if (resp.status === 404) {
              error = `Model not found: ${apiModel}`;
            } else {
              error = `HTTP ${resp.status}: ${responseText.slice(0, 100)}`;
            }
          } catch (err) {
            error = `Network error: ${err instanceof Error ? err.message : String(err)}`;
          }
          break;
        }

        case 'dashscope': {
          const apiModel = model ? (MODEL_API_IDS[model]?.apiModel || model) : 'qwen3.8-flash';
          try {
            const resp = await fetch(`${getDashScopeUpstreamBaseUrl()}/chat/completions`, {
              method: 'POST',
              headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({ model: apiModel, messages: [{ role: 'user', content: testPrompt }], max_tokens: 10 }),
            });
            latencyMs = Date.now() - startTime;
            const responseText = await resp.text();
            if (resp.ok) {
              try {
                const data = JSON.parse(responseText) as { choices?: Array<{ message?: { content?: string | null } }> };
                response = data.choices?.[0]?.message?.content?.trim() || '';
                success = response.includes(expectedAnswer);
                if (!success) error = `Model returned: ${response} (expected ${expectedAnswer})`;
              } catch {
                error = `DashScope returned non-JSON response: ${responseText.slice(0, 100)}`;
              }
            } else if (resp.status === 401) {
              error = 'Invalid API key';
            } else if (resp.status === 404) {
              error = `Model not found: ${apiModel}`;
            } else {
              error = `HTTP ${resp.status}: ${responseText.slice(0, 100)}`;
            }
          } catch (err) {
            error = `Network error: ${err instanceof Error ? err.message : String(err)}`;
          }
          break;
        }

        case 'xai': {
          // PAN-6367: list models instead of prompting; Grok 4.x reasons before answering.
          try {
            const resp = await fetch(`${PROVIDERS.xai.baseUrl}/models`, { headers: { Authorization: `Bearer ${apiKey}` } });
            latencyMs = Date.now() - startTime;
            if (resp.ok) {
              const ids = ((await resp.json()) as { data?: Array<{ id?: string }> }).data?.map((entry) => entry.id) ?? [];
              success = !model || ids.includes(model);
              response = `${ids.length} models listed`;
              if (!success) error = xaiNotAvailableReason(model!, ids.filter((id) => id !== undefined)) ?? `Model not found: ${model}`;
            } else if (resp.status === 401 || resp.status === 403) {
              error = 'Invalid API key';
            } else {
              error = `HTTP ${resp.status}: ${(await resp.text()).slice(0, 100)}`;
            }
          } catch (err) {
            error = `Network error: ${err instanceof Error ? err.message : String(err)}`;
          }
          break;
        }

        default:
          error = `Unknown provider: ${provider}`;
      }

      return jsonResponse({ success, error, response, latencyMs, model: model || 'default' });
    });
  })),
);

// ─── Route: POST /api/settings/validate-api-key ──────────────────────────────

const postValidateApiKeyRoute = HttpRouter.add(
  'POST',
  '/api/settings/validate-api-key',
  httpHandler(Effect.gen(function* () {
    const body = yield* readJsonBody;
    const { provider, apiKey } = body as Record<string, string | undefined>;

    if (!provider || !apiKey) {
      return jsonResponse({ error: 'Provider and apiKey are required' }, { status: 400 });
    }

    if (!['openai', 'google', 'kimi', 'minimax', 'zai', 'mimo', 'nous', 'dashscope'].includes(provider)) {
      return jsonResponse({ error: `Unsupported provider: ${provider}` }, { status: 400 });
    }

    // Validate by listing models or sending a probe request. Errors returned as data.
    return yield* Effect.promise(async () => {
      let valid = false;
      let error: string | null = null;
      let models: string[] = [];

      switch (provider) {
        case 'openai': {
          try {
            const resp = await fetch('https://api.openai.com/v1/models', {
              headers: { 'Authorization': `Bearer ${apiKey}` },
            });
            if (resp.ok) {
              const data = await resp.json() as { data: Array<{ id: string }> };
              valid = true;
              models = data.data
                .map(m => m.id)
                .filter(id => id.includes('gpt-') || id.includes('o1') || id.includes('o3'));
            } else if (resp.status === 401) {
              error = 'Invalid API key';
            } else if (resp.status === 429) {
              error = 'Rate limit exceeded';
            } else {
              error = `HTTP error: ${resp.status}`;
            }
          } catch (err) {
            error = `Network error: ${err instanceof Error ? err.message : String(err)}`;
          }
          break;
        }

        case 'google': {
          try {
            const endpoint = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash-preview' + ':generateContent';
            const resp = await fetch(`${endpoint}?key=${apiKey}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ contents: [{ parts: [{ text: 'test' }] }] }),
            });
            if (resp.ok || resp.status === 400) {
              valid = true;
              models = ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-pro-preview', 'gemini-3-flash-preview', 'gemini-3.1-flash-lite'];
            } else if (resp.status === 401 || resp.status === 403) {
              error = 'Invalid API key';
            } else if (resp.status === 429) {
              error = 'Rate limit exceeded';
            } else {
              error = `HTTP error: ${resp.status}`;
            }
          } catch (err) {
            error = `Network error: ${err instanceof Error ? err.message : String(err)}`;
          }
          break;
        }

        case 'kimi': {
          try {
            const resp = await fetch(`${getKimiAnthropicBaseUrl(apiKey)}/v1/models`, {
              headers: { 'Authorization': `Bearer ${apiKey}`, 'anthropic-version': '2023-06-01' },
            });
            if (resp.ok) {
              const data = await resp.json() as { data?: Array<{ id: string }> };
              valid = true;
              models = data.data?.map(m => m.id) || ['k3.1-pro'];
            } else if (resp.status === 401) {
              error = 'Invalid API key';
            } else if (resp.status === 429) {
              error = 'Rate limit exceeded';
            } else {
              error = `HTTP error: ${resp.status}`;
            }
          } catch (err) {
            error = `Network error: ${err instanceof Error ? err.message : String(err)}`;
          }
          break;
        }

        case 'minimax': {
          try {
            const resp = await fetch('https://api.minimax.io/anthropic/v1/models', {
              headers: { 'Authorization': `Bearer ${apiKey}`, 'anthropic-version': '2023-06-01' },
            });
            if (resp.ok) {
              const data = await resp.json() as { data?: Array<{ id: string }> };
              valid = true;
              models = data.data?.map(m => m.id) || ['MiniMax-M4', 'MiniMax-M3.1-Flash'];
            } else if (resp.status === 401) {
              error = 'Invalid API key';
            } else if (resp.status === 429) {
              error = 'Rate limit exceeded';
            } else {
              error = `HTTP error: ${resp.status}`;
            }
          } catch (err) {
            error = `Network error: ${err instanceof Error ? err.message : String(err)}`;
          }
          break;
        }

        case 'zai': {
          try {
            const resp = await fetch('https://api.z.ai/api/anthropic/v1/models', {
              headers: { 'Authorization': `Bearer ${apiKey}`, 'anthropic-version': '2023-06-01' },
            });
            if (resp.ok) {
              const data = await resp.json() as { data?: Array<{ id: string }> };
              valid = true;
              models = data.data?.map(m => m.id) || ['glm-5.4'];
            } else if (resp.status === 401) {
              error = 'Invalid API key';
            } else if (resp.status === 429) {
              error = 'Rate limit exceeded';
            } else {
              error = `HTTP error: ${resp.status}`;
            }
          } catch (err) {
            error = `Network error: ${err instanceof Error ? err.message : String(err)}`;
          }
          break;
        }

        case 'mimo': {
          // MiMo subscription endpoint does not expose /v1/models; validate via a lightweight messages request
          try {
            const resp = await fetch('https://token-plan-sgp.xiaomimimo.com/anthropic/v1/messages', {
              method: 'POST',
              headers: { 'Authorization': `Bearer ${apiKey}`, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
              body: JSON.stringify({ model: 'mimo-v2.6-pro', messages: [{ role: 'user', content: 'Hi' }], max_tokens: 1 }),
            });
            if (resp.ok) {
              valid = true;
              models = ['mimo-v2.6-pro', 'mimo-v2.6-flash', 'mimo-v2.6-pro-ultraspeed'];
            } else if (resp.status === 401) {
              error = 'Invalid API key';
            } else if (resp.status === 429) {
              error = 'Rate limit exceeded';
            } else {
              error = `HTTP error: ${resp.status}`;
            }
          } catch (err) {
            error = `Network error: ${err instanceof Error ? err.message : String(err)}`;
          }
          break;
        }

        case 'nous': {
          try {
            const resp = await fetch('https://inference-api.nousresearch.com/v1/models', {
              headers: { 'Authorization': `Bearer ${apiKey}` },
            });
            if (resp.ok) {
              const data = await resp.json() as { data?: Array<{ id: string }> };
              valid = true;
              models = data.data?.map(m => m.id) || ['qwen/qwen3.6-plus'];
            } else if (resp.status === 401) {
              error = 'Invalid API key';
            } else if (resp.status === 429) {
              error = 'Rate limit exceeded';
            } else {
              error = `HTTP error: ${resp.status}`;
            }
          } catch (err) {
            error = `Network error: ${err instanceof Error ? err.message : String(err)}`;
          }
          break;
        }

        case 'dashscope': {
          try {
            const resp = await fetch(`${getDashScopeUpstreamBaseUrl()}/models`, {
              headers: { 'Authorization': `Bearer ${apiKey}` },
            });
            if (resp.ok) {
              const data = await resp.json() as { data?: Array<{ id: string }> };
              valid = true;
              models = data.data?.map(m => m.id) || ['qwen4-max', 'qwen3.7-max', 'qwen3.7-plus', 'qwen3.8-flash'];
            } else if (resp.status === 401) {
              error = 'Invalid API key';
            } else if (resp.status === 429) {
              error = 'Rate limit exceeded';
            } else {
              error = `HTTP error: ${resp.status}`;
            }
          } catch (err) {
            error = `Network error: ${err instanceof Error ? err.message : String(err)}`;
          }
          break;
        }
      }

      return jsonResponse({ valid, provider, models: valid ? models : undefined, error: error || undefined });
    });
  })),
);

// ─── Routes: Conversation search status / reindex ─────────────────────────────

const getConversationSearchStatusRoute = HttpRouter.add(
  'GET',
  '/api/settings/conversation-search/status',
  httpHandler(Effect.gen(function* () {
    return yield* Effect.tryPromise({
      try: async () => {
        const at = Date.now();
        const status = await getConversationSearchStatus();
        servedPageAnswer('conversationSearch', () => status, at);
        return jsonResponse(status);
      },
      catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
    });
  })),
);

// ─── Route: PUT /api/settings ─────────────────────────────────────────────────

const putSettingsRoute = HttpRouter.add(
  'PUT',
  '/api/settings',
  httpHandler(Effect.gen(function* () {
    const body = yield* readJsonBody;

    return yield* Effect.promise(async () => {
      try {
        const newSettings = body as Parameters<typeof validateSettingsApi>[0];
        const validation = validateSettingsApi(newSettings);
        // PAN-5695: a value with the mask character that is not an unchanged mask was typed after
        // the mask; refuse it instead of keeping the old key and reporting success.
        const maskErrors = [...editedSecretMaskErrors(newSettings), ...unknownTrackerKeyErrors(newSettings)];
        if (!validation.valid || maskErrors.length > 0) {
          return jsonResponse({ error: [...maskErrors, ...validation.errors].join('; ') }, { status: 400 });
        }
        await saveSettingsApi(newSettings);
        await applySavedSettings();
        return jsonResponse({
          success: true,
          message: 'Settings saved to config.yaml',
          warnings: validation.warnings.length > 0 ? validation.warnings : undefined,
        });
      } catch (err) {
        throw new Error(err instanceof Error ? err.message : String(err));
      }
    });
  })),
);

// ─── Route: PUT /api/settings/ui-theme ────────────────────────────────────────
// The frontend syncs its resolved theme here on load and on toggle. New tmux
// sessions stamp their pane background from this value so Claude Code's
// `theme: auto` detects the dashboard theme even when started headless.

const putUiThemeRoute = HttpRouter.add(
  'PUT',
  '/api/settings/ui-theme',
  httpHandler(Effect.gen(function* () {
    const body = yield* readJsonBody;

    return yield* Effect.promise(async () => {
      const theme = (body as { theme?: unknown } | null)?.theme;
      if (theme !== 'light' && theme !== 'dark') {
        return jsonResponse({ error: "theme must be 'light' or 'dark'" }, { status: 400 });
      }
      await setUiTheme(theme);
      return jsonResponse({ success: true });
    });
  })),
);

// ─── Route: PUT /api/settings/design-language ─────────────────────────────────
// The Overdeck Theme (Ledger/Broadsheet) picker saves here directly instead of
// GET-then-PUT /api/settings: that client round trip left a window in which a
// concurrent settings save (another tab, or the top-level Settings form) could
// commit and then be silently overwritten by this save's now-stale snapshot of
// every other field. A single request that only ever carries `theme` and reads
// the current document fresh server-side removes that window (PAN-3410 review
// finding — no-loss guarantee, FR-7).

const putDesignLanguageRoute = HttpRouter.add(
  'PUT',
  '/api/settings/design-language',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;
    const body = yield* readJsonBody;

    return yield* Effect.promise(async () => {
      const theme = (body as { theme?: unknown } | null)?.theme;
      if (!isDesignLanguage(theme)) {
        return jsonResponse({ error: `theme ${DESIGN_LANGUAGE_RULE}` }, { status: 400 });
      }
      await saveDesignLanguage(theme);
      return jsonResponse({ success: true });
    });
  })),
);

// ─── Route: GET /api/settings/openrouter/models ──────────────────────────────

const getOpenRouterModelsRoute = HttpRouter.add(
  'GET',
  '/api/settings/openrouter/models',
  httpHandler(Effect.gen(function* () {
    const orService = yield* OpenRouterService;
    const models = yield* orService.fetchModels();
    const favorites = getOpenRouterFavorites();
    return jsonResponse({ models: includeOpenRouterFavorites(models, favorites), favorites });
  })),
);

// ─── Route: PUT /api/settings/openrouter/favorites ───────────────────────────

const putOpenRouterFavoritesRoute = HttpRouter.add(
  'PUT',
  '/api/settings/openrouter/favorites',
  httpHandler(Effect.gen(function* () {
    const body = yield* readJsonBody;
    const { favorites } = body as { favorites?: unknown };

    if (!Array.isArray(favorites)) {
      return jsonResponse({ error: 'favorites must be an array of model IDs' }, { status: 400 });
    }

    const modelIds = favorites.filter((f): f is string => typeof f === 'string');
    return yield* Effect.promise(async () => {
      try {
        await saveOpenRouterFavorites(modelIds);
        return jsonResponse({ success: true, favorites: modelIds });
      } catch (err) {
        throw new Error(err instanceof Error ? err.message : String(err));
      }
    });
  })),
);

// ─── Route: PUT /api/settings/openrouter/api-key ─────────────────────────────

const putOpenRouterApiKeyRoute = HttpRouter.add(
  'PUT',
  '/api/settings/openrouter/api-key',
  httpHandler(Effect.gen(function* () {
    const body = yield* readJsonBody;
    const { apiKey } = body as { apiKey?: unknown };

    if (apiKey !== undefined && typeof apiKey !== 'string') {
      return jsonResponse({ error: 'apiKey must be a string when provided' }, { status: 400 });
    }
    // PAN-5695: an unchanged mask keeps the stored key (the save restores it); an edited one is refused.
    if (isEditedSecretMask(apiKey)) {
      return jsonResponse({ error: 'Clear the field and enter the whole API key' }, { status: 400 });
    }

    return yield* Effect.promise(async () => {
      try {
        const settings = await updateProviderApiKey('openrouter', apiKey?.trim() || undefined);
        return jsonResponse({
          success: true,
          apiKey: maskSecret(settings.api_keys.openrouter),
          message: 'OpenRouter API key saved',
        });
      } catch (err) {
        throw new Error(err instanceof Error ? err.message : String(err));
      }
    });
  })),
);

// ─── Route: POST /api/settings/openrouter/test-key ───────────────────────────

const postOpenRouterTestKeyRoute = HttpRouter.add(
  'POST',
  '/api/settings/openrouter/test-key',
  httpHandler(Effect.gen(function* () {
    const body = yield* readJsonBody;
    const { apiKey: sentKey } = body as { apiKey?: string };

    if (!sentKey) {
      return jsonResponse({ error: 'apiKey is required' }, { status: 400 });
    }
    // PAN-5695: a masked key means the stored OpenRouter key.
    const apiKey = resolveSecretInput(sentKey, loadSettingsApi().api_keys.openrouter);
    if (!apiKey) {
      return jsonResponse({ error: 'Enter the whole API key to test it' }, { status: 400 });
    }

    const orService = yield* OpenRouterService;
    const result = yield* orService.validateApiKey(apiKey);
    return jsonResponse(result);
  })),
);

// ─── Route: GET /api/settings/harness-policy ────────────────────────────────

const SAFE_MODEL_PATTERN = /^[a-zA-Z0-9_.:@\/[\]-]+$/;

const getHarnessPolicyRoute = HttpRouter.add(
  'GET',
  '/api/settings/harness-policy',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    return yield* Effect.promise(async () => {
      const url = new URL(request.url, 'http://localhost');
      const models = parseHarnessPolicyModels(url.searchParams.get('models'));

      if (!models) {
        return jsonResponse({ error: 'Valid models parameter is required' }, { status: 400 });
      }

      // The per-model loop is factored into a pure helper
      // (src/lib/harness-policy-decisions.ts) so it can be unit-tested
      // without an Effect HTTP server. The helper emits 'ohmypi' decisions
      // — the prior 'pi' key was silently dropping the ToS block that
      // pickers query under 'ohmypi' (PAN-2528).
      const decisions = await buildHarnessPolicyDecisions(models, getProviderAuthMode);
      return jsonResponse({ decisions });
    });
  })),
);

// ─── Route: GET /api/settings/handoff-authors ────────────────────────────────

const getHandoffAuthorsRoute = HttpRouter.add(
  'GET',
  '/api/settings/handoff-authors',
  httpHandler(Effect.sync(() => jsonResponse({ harnesses: handoffAuthorHarnesses() }))),
);

// ─── Route: POST /api/settings/provider-env-conflicts ────────────────────────
// PAN-6288: a POST because resolving a provider's env can start Ollama or a proxy and probe the provider.

const postProviderEnvConflictsRoute = HttpRouter.add(
  'POST',
  '/api/settings/provider-env-conflicts',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const rejected = rejectUnsafeDashboardMutationRequest(request);
    if (rejected) return rejected;
    const model = ((yield* readJsonBody) as { model?: unknown } | null)?.model;
    return yield* Effect.promise(async () => {
      if (typeof model !== 'string' || !SAFE_MODEL_PATTERN.test(model)) {
        return jsonResponse({ error: 'Valid model parameter is required' }, { status: 400 });
      }
      try {
        // PAN-7431: Gemini runs only on Antigravity, which needs no provider env. PAN-8204: Claude Code runs no custom gateway.
        const harness = ({ google: 'antigravity', custom: 'pi' } as Record<string, 'antigravity' | 'pi' | undefined>)[getProviderForModel(model).name];
        const providerEnv = await getProviderEnvForModel(model, harness);
        const conflicts = await Effect.runPromise(detectProviderEnvConflicts(providerEnv));
        // PAN-5695: the values are provider keys and tokens; report them masked.
        return jsonResponse({ conflicts: conflicts.map((c) => ({ ...c, userValue: maskSecret(c.userValue), proposedValue: maskSecret(c.proposedValue) })) });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return jsonResponse({ error: msg }, { status: 500 });
      }
    });
  })),
);

// ─── Compose all routes into a single Layer ───────────────────────────────────

export const settingsRouteLayer = Layer.mergeAll(
  getSettingsRoute,
  getAvailableModelsRoute,
  getOptimalDefaultsRoute,
  getMiniMaxDefaultsRoute,
  getModelAccessRoute,
  getClaudeAuthRoute,
  getOpenAIAuthRoute,
  postTestApiKeyRoute,
  postValidateApiKeyRoute,
  getConversationSearchStatusRoute,
  conversationSearchReindexRouteLayer,
  settingsGatewayRouteLayer,
  a2aAgentsRouteLayer,
  putSettingsRoute,
  putUiThemeRoute,
  putDesignLanguageRoute,
  getOpenRouterModelsRoute,
  putOpenRouterFavoritesRoute,
  putOpenRouterApiKeyRoute,
  postOpenRouterTestKeyRoute,
  getHarnessPolicyRoute,
  getHandoffAuthorsRoute,
  postProviderEnvConflictsRoute,
);

export default settingsRouteLayer;
