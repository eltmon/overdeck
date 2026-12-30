import { launchModelId } from './model-retirements.js';
import type { AnthropicModel, GoogleModel } from './settings.js';

/** Overdeck ids `agy acp` can serve, mapped to its `model` config value (PAN-5587 D8; Claude ids in sign-in mode, PAN-6468 D5). */
export const ANTIGRAVITY_MODEL_IDS: Readonly<Partial<Record<GoogleModel | AnthropicModel, string>>> = {
  'gemini-4-neon': 'gemini-4-neon',
  'gemini-4-carbon': 'gemini-4-carbon',
  'gemini-4-hydrogen': 'gemini-4-hydrogen',
  'gemini-helium': 'gemini-helium',
  'gemini-3.8-flash': 'gemini-3.8-flash',
  'gemini-3.6-flash': 'gemini-3.6-flash',
  'gemini-3.1-pro-preview': 'gemini-3.1-pro',
  'claude-opus-5-5': 'claude-opus-5-5',
  'claude-sonnet-5-5': 'claude-sonnet-5-5',
};

/** A retired id answers for the successor it runs on (PAN-8044), so a role that still names one stays valid. */
export function isAntigravityModel(modelId: string): boolean {
  return Object.hasOwn(ANTIGRAVITY_MODEL_IDS, launchModelId(modelId));
}

export function antigravityModelIds(): string[] {
  return Object.keys(ANTIGRAVITY_MODEL_IDS);
}

/** The served ids that are Gemini models (the Claude ids belong to Anthropic and keep their own harness rules). */
export function antigravityGeminiModelIds(): string[] {
  return antigravityModelIds().filter((id) => id.startsWith('gemini-'));
}

/** PAN-7431: why a served Gemini model is refused on every other harness. Kept here, with no import but the retirement table, for the dashboard bundle. */
export const GEMINI_ANTIGRAVITY_ONLY_REASON = 'Gemini models run only through Antigravity. Select the Antigravity harness.';

/** PAN-7431: why a Gemini model that Antigravity does not serve is refused on every harness. */
export function geminiNotServedReason(modelId: string): string {
  return `Antigravity does not serve ${modelId}, and Gemini models run on no other harness. Select one of: ${antigravityGeminiModelIds().join(', ')}.`;
}

export function translateAntigravityModelId(modelId: string): string {
  const value = (ANTIGRAVITY_MODEL_IDS as Record<string, string | undefined>)[launchModelId(modelId)];
  if (!value) throw new Error(`Antigravity does not serve "${modelId}". Select one of: ${antigravityModelIds().join(', ')}.`);
  return value;
}
