/**
 * TTS Summarizer Service
 *
 * Batches recent activity.entry events and sends them to a cheap model
 * (default: gpt-5.4-mini) to produce concise, natural-language TTS utterances.
 *
 * - Off by default — enabled via tts.summarizer.enabled in ~/.overdeck/config.yaml
 * - Configurable model and batch window
 * - Emits activity.tts events that pan-tts consumes
 */

import { audienceOf } from '@overdeck/contracts';
import { loadConfigSync } from '../../../lib/config-yaml.js';
import { initEventStore, type StoredEvent } from '../event-store.js';
import { emitActivityTts } from '../../../lib/activity-logger.js';
import { isBackgroundFeatureEnabled } from '../../../lib/background-ai/features.js';
import { recordBackgroundAiCost } from '../../../lib/background-ai/cost.js';
import { modelSupportsSamplingParams } from '../../../lib/model-capabilities.js';
import { NetworkPausedError } from '../../../lib/network/network-call.js';
import { networkFetch } from '../../../lib/network/outbound.js';

// ─── Types ────────────────────────────────────────────────────────────────────

interface SummarizerState {
  timer: ReturnType<typeof setInterval> | null;
  unsubscribe: (() => void) | null;
  buffer: ActivityItem[];
  lastFlush: number;
}

export interface ActivityItem {
  source: string;
  level: string;
  message: string;
  issueId?: string;
  timestamp: string;
}

interface OpenAIChatCompletion {
  choices: Array<{
    message: { content: string };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
  };
}

interface SummarizerResult {
  text: string;
  inputTokens: number;
  outputTokens: number;
}

// ─── Prompt ───────────────────────────────────────────────────────────────────

const SYSTEM_PROMPT = `You are a concise voice narrator for a software development dashboard.
Your job: review recent activity and produce a SINGLE brief utterance suitable for text-to-speech.

Rules:
- MAXIMUM 120 characters. Shorter is better.
- Speak in present tense, like a calm assistant giving a quick update.
- Mention issue IDs naturally (e.g. "PAN-123" not "Issue P-A-N dash 1-2-3").
- If multiple things happened, synthesize into one coherent sentence — don't list them.
- Skip trivial or redundant details. Focus on meaningful state changes.
- Never output bullet points, quotes, or formatting. Just plain spoken text.
- If there's nothing noteworthy, reply with exactly: <silence>

Examples:
Input: "PAN-456 review passed", "PAN-456 tests running"
Output: "PAN-456 passed review and tests are now running."

Input: "PAN-789 merged to main", "Dashboard started in development mode"
Output: "PAN-789 has been merged to main."

Input: "PAN-123 verification failed: lint errors"
Output: "PAN-123 verification failed due to lint errors."

Input: "Agent idle", "Agent idle"
Output: <silence>`;

// ─── State ────────────────────────────────────────────────────────────────────

const state: SummarizerState = {
  timer: null,
  unsubscribe: null,
  buffer: [],
  lastFlush: 0,
};

// ─── API call ─────────────────────────────────────────────────────────────────

export function buildSummarizerRequestBody(model: string, items: ActivityItem[]) {
  return {
    model,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      {
        role: 'user',
        content: `Recent activity:\n${items.map(i => `- ${i.message}`).join('\n')}`,
      },
    ],
    // Sampling-restricted models (Sonnet 5+, Opus 4.7+, Fable) 400 on temperature (PAN-4327).
    ...(modelSupportsSamplingParams(model) ? { temperature: 0.4 } : {}),
    max_tokens: 80,
  };
}

async function callSummarizer(
  model: string,
  apiKey: string,
  items: ActivityItem[]
): Promise<SummarizerResult | null> {
  const body = buildSummarizerRequestBody(model, items);

  try {
    // Nobody waits for a narration: it is background work, although it is a POST.
    const res = await networkFetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
    }, { lane: 'background', write: false });

    if (!res.ok) {
      const errText = await res.text().catch(() => 'unknown');
      console.warn(`[tts-summarizer] OpenAI error ${res.status}: ${errText}`);
      return null;
    }

    const data = (await res.json()) as OpenAIChatCompletion;
    const text = data.choices?.[0]?.message?.content?.trim() ?? '';
    if (!text || text === '<silence>') return null;
    return {
      text,
      inputTokens: data.usage?.prompt_tokens ?? 0,
      outputTokens: data.usage?.completion_tokens ?? 0,
    };
  } catch (err) {
    if (!(err instanceof NetworkPausedError)) console.warn('[tts-summarizer] API call failed:', err);
    return null;
  }
}

// ─── Flush logic ──────────────────────────────────────────────────────────────

async function flush(): Promise<void> {
  const { config } = loadConfigSync();
  if (!config.ttsSummarizer.enabled) return;
  // Low-cost mode (or an explicit ttsSummarizer toggle) disables narration.
  if (!isBackgroundFeatureEnabled('ttsSummarizer', config)) return;

  const items = state.buffer.splice(0);
  if (items.length === 0) return;

  const apiKey = config.apiKeys.openai;
  if (!apiKey) {
    console.warn('[tts-summarizer] OpenAI API key not configured; skipping summary');
    return;
  }

  const result = await callSummarizer(config.ttsSummarizer.model, apiKey, items);
  if (!result) return;

  // Record token spend so background narration is visible in the cost ledger.
  recordBackgroundAiCost({
    feature: 'ttsSummarizer',
    provider: 'openai',
    model: config.ttsSummarizer.model,
    usage: { inputTokens: result.inputTokens, outputTokens: result.outputTokens },
  });

  // Priority: error-level items in batch → 0, warn → 1, otherwise 2
  const hasError = items.some(i => i.level === 'error');
  const hasWarn = items.some(i => i.level === 'warn');
  const priority = hasError ? 0 : hasWarn ? 1 : 2;

  try {
    emitActivityTts({
      utterance: result.text,
      priority,
      source: 'tts-summarizer',
      eventType: 'ttsSummary.generated',
    });
  } catch {
    // Non-fatal
  }

  state.lastFlush = Date.now();
}

// ─── Event handler ────────────────────────────────────────────────────────────

function onEvent(event: StoredEvent): void {
  if (event.type !== 'activity.entry') return;

  const payload = event.payload as Record<string, unknown>;
  // PAN-6732: phase timings and request logs are not worth speaking.
  if (audienceOf(payload) === 'diagnostic') return;
  const item: ActivityItem = {
    source: String(payload.source ?? 'unknown'),
    level: String(payload.level ?? 'info'),
    message: String(payload.message ?? ''),
    issueId: payload.issueId ? String(payload.issueId) : undefined,
    timestamp: event.timestamp,
  };

  if (!item.message) return;

  state.buffer.push(item);

  // Cap buffer size to avoid unbounded growth if flush is stuck
  if (state.buffer.length > 50) {
    state.buffer.splice(0, state.buffer.length - 50);
  }
}

// ─── Lifecycle ────────────────────────────────────────────────────────────────

export async function startTtsSummarizer(): Promise<void> {
  if (state.timer !== null) return; // Already running

  const { config } = loadConfigSync();
  if (!config.ttsSummarizer.enabled) {
    console.log('[tts-summarizer] Disabled (tts.summarizer.enabled=false)');
    return;
  }

  // Ensure the shared event store is fully initialized before subscribing —
  // main.ts starts the summarizer before route handlers can trigger lazy init.
  const store = await initEventStore();
  state.unsubscribe = store.subscribe(onEvent);

  const intervalMs = config.ttsSummarizer.batchWindowSeconds * 1000;
  state.timer = setInterval(() => {
    flush().catch(() => {
      // Swallow errors — must not crash the server
    });
  }, intervalMs);

  console.log(
    `[tts-summarizer] Started (model=${config.ttsSummarizer.model}, window=${config.ttsSummarizer.batchWindowSeconds}s)`
  );
}

export function stopTtsSummarizer(): void {
  if (state.timer !== null) {
    clearInterval(state.timer);
    state.timer = null;
  }
  if (state.unsubscribe) {
    state.unsubscribe();
    state.unsubscribe = null;
  }
  state.buffer = [];
}
