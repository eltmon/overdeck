import { MODEL_DEPRECATIONS } from './model-deprecations.js';

/**
 * Models a provider switched off (PAN-8044): who stopped them, and since when
 * (`null` when the provider's page gives no date). The successor stands in
 * MODEL_DEPRECATIONS, one hop only.
 *
 * An id with a row here runs on its successor at every launch, while the id the
 * user stored stays stored. An id in MODEL_DEPRECATIONS without a row here still
 * launches as written when a conversation or `--model` names it.
 *
 * The dashboard page loads this file: import nothing but the deprecation table.
 */
export const RETIRED_MODELS: Readonly<Record<string, { by: string; since: string | null }>> = {
  // docs.grok.com/developers/release-notes
  'grok-build-0.1': { by: 'xAI', since: '2026-11-19' },
  // aistudio.google.com/docs/deprecations
  'gemini-4-argon': { by: 'Google', since: '2026-12-15' },
  // docs.mistral.ai/getting-started/models
  'codestral-latest': { by: 'Mistral', since: '2026-12-31' },
  // console.groq.com/docs/deprecations
  'llama-3.3-70b-versatile': { by: 'Groq', since: '2026-08-16' },
  'llama-3.1-8b-instant': { by: 'Groq', since: '2026-08-16' },
  // Moonshot plans to retire every K2 model by the end of December 2026 and gives no date per model.
  'kimi-k2': { by: 'Moonshot', since: null },
  'kimi-k2.5': { by: 'Moonshot', since: null },
  'kimi-k2.6': { by: 'Moonshot', since: null },
  'K2.6-code-preview': { by: 'Moonshot', since: null },
  'kimi-k2.7-code': { by: 'Moonshot', since: null },
};

/** The id a launch uses: the successor of a RETIRED_MODELS id, else the id itself. */
export function launchModelId(model: string): string {
  return Object.hasOwn(RETIRED_MODELS, model) ? MODEL_DEPRECATIONS[model] ?? model : model;
}

/** The id a setting or a draft runs on: every deprecated id resolves here, retired or not. */
export function settingModelId(model: string): string {
  return Object.hasOwn(MODEL_DEPRECATIONS, model) ? MODEL_DEPRECATIONS[model]! : model;
}

/**
 * The id to store when `requested` arrives for a row that holds `stored`: a newly
 * named retired id becomes its successor, and the stored id stays as it is.
 */
export function chosenModelId(requested: string | undefined, stored: string | null | undefined): string | undefined {
  return requested && requested !== stored ? launchModelId(requested) : stored ?? undefined;
}

/** True when `next` is the successor of the retired id `current`. */
export function adoptsSuccessor(current: string | null | undefined, next: string | undefined): boolean {
  return !!current && !!next && current !== next && launchModelId(current) === next;
}

/**
 * Why `model` is gone and what runs instead, or null for a live id. `reason`
 * follows the model's name; `today` is YYYY-MM-DD. For a date still ahead the
 * reason is a full clause that names the model by `name`.
 */
export function modelRetirement(model: string, today: string, name = model): { successor: string; reason: string } | null {
  const successor = Object.hasOwn(MODEL_DEPRECATIONS, model) ? MODEL_DEPRECATIONS[model] : undefined;
  if (!successor) return null;
  const retired = Object.hasOwn(RETIRED_MODELS, model) ? RETIRED_MODELS[model] : undefined;
  if (!retired) return { successor, reason: 'is no longer offered in Overdeck' };
  if (!retired.since) return { successor, reason: `is no longer offered by ${retired.by}` };
  if (retired.since > today) return { successor, reason: `${retired.by} ends ${name} on ${retired.since}` };
  return { successor, reason: `is no longer offered by ${retired.by} since ${retired.since}` };
}

/** The whole sentence for a retired id, or null for a live one. */
export function retirementSentence(
  model: string,
  today: string,
  nameOf: (id: string) => string = (id) => id,
): string | null {
  const name = nameOf(model);
  const retirement = modelRetirement(model, today, name);
  if (!retirement) return null;
  const first = retirement.reason.startsWith('is ') ? `${name} ${retirement.reason}` : retirement.reason;
  return `${first}. It runs on ${nameOf(retirement.successor)}.`;
}
