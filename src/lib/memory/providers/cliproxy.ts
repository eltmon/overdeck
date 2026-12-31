import { ensureCliproxyClientKey } from '../../cliproxy.js';
import { CLIPROXY_BASE_URL } from '../../cliproxy-endpoint.js';
import { modelSupportsSamplingParams } from '../../model-capabilities.js';
import {
  buildJsonExtractionPrompt,
  calculateExtractionCost,
  parseJsonPayload,
  recordExtractionCost,
  ExtractionProviderAuthError,
  type ExtractionProvider,
  type ExtractionProviderOptions,
  type ExtractionProviderResult,
  type ExtractionUsage,
} from './types.js';

const DEFAULT_MODEL = 'gpt-4.1-nano';

type FetchFn = typeof fetch;

interface AnthropicCompatibleResponse {
  id?: string;
  content?: Array<{ type?: string; text?: string }>;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
}

export class CliproxyExtractionProvider implements ExtractionProvider {
  readonly name = 'cliproxy';
  readonly defaultModel = DEFAULT_MODEL;

  constructor(
    private readonly baseUrl = CLIPROXY_BASE_URL,
    private readonly fetchFn: FetchFn = fetch,
    // Lazy: the registry builds this provider at import time, so the default
    // must not touch the cliproxy export until extract() runs.
    private readonly readKey: () => Promise<string> = () => ensureCliproxyClientKey(),
  ) {}

  async extract<T>(
    prompt: string,
    jsonSchema: unknown,
    options: ExtractionProviderOptions = {},
  ): Promise<ExtractionProviderResult<T>> {
    const model = options.model ?? this.defaultModel;
    let key: string;
    try {
      key = await this.readKey();
    } catch (cause) {
      // A missing per-install key (PAN-6255) is handled like a 401.
      throw new ExtractionProviderAuthError(this.name, 'CLIProxy client key is unavailable', { cause });
    }
    const response = await this.fetchFn(`${this.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
        'x-api-key': key,
      },
      body: JSON.stringify({
        model,
        max_tokens: options.maxTokens ?? 2048,
        // Sampling-restricted models (Sonnet 5+, Opus 4.7+, Fable) 400 on temperature (PAN-4327).
        ...(modelSupportsSamplingParams(model) ? { temperature: options.temperature ?? 0 } : {}),
        messages: [{ role: 'user', content: buildJsonExtractionPrompt(prompt, jsonSchema) }],
      }),
      signal: options.signal,
    });

    if (!response.ok) {
      // Include the response body — for an unmapped model cliproxy returns a
      // body like {"error":{"message":"unknown provider for model X"}}, which is
      // the actionable part the operator needs (drop it and the error is useless).
      const body = await response.text().catch(() => '');
      const detail = extractCliproxyErrorMessage(body);
      const message = `cliproxy extraction failed: HTTP ${response.status}${detail ? ` — ${detail}` : ''}`;
      if (response.status === 401 || response.status === 403) {
        throw new ExtractionProviderAuthError(this.name, message);
      }
      throw new Error(message);
    }

    const body = await response.json() as AnthropicCompatibleResponse;
    const text = (body.content ?? [])
      .filter((block) => block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n');
    const usage: ExtractionUsage = {
      input: body.usage?.input_tokens ?? 0,
      output: body.usage?.output_tokens ?? 0,
      cacheRead: body.usage?.cache_read_input_tokens ?? 0,
      cacheWrite: body.usage?.cache_creation_input_tokens ?? 0,
    };
    const cost = calculateExtractionCost(this.name, model, usage);
    const requestId = body.id ? `cliproxy-${body.id}` : undefined;

    recordExtractionCost({ provider: this.name, model, usage, cost, identity: options.identity, requestId });

    return {
      data: parseJsonPayload<T>(text),
      usage,
      cost,
      model,
      provider: this.name,
      requestId,
    };
  }
}

/** Pull the human-readable message out of cliproxy's Anthropic-style error body. */
function extractCliproxyErrorMessage(body: string): string {
  if (!body) return '';
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } };
    const message = parsed.error?.message;
    if (typeof message === 'string' && message.trim()) return message.trim();
  } catch {
    // Not JSON — fall through to the raw (bounded) body.
  }
  return body.length > 200 ? `${body.slice(0, 200)}…` : body;
}
