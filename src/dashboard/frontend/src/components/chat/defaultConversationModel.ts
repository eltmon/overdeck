import { readSettings } from '../../lib/settingsRead';
import type { SettingsConfig } from '../Settings/types';
import { settingModelId } from '../../../../../lib/model-retirements.js';

const SETTINGS_STORAGE_KEY = 'pan-settings-cache';
export const FALLBACK_DEFAULT_CONVERSATION_MODEL = '';

let defaultConversationModel = FALLBACK_DEFAULT_CONVERSATION_MODEL;
let writtenDefaultConversationModel = FALLBACK_DEFAULT_CONVERSATION_MODEL;
let settingsRequest: Promise<void> | null = null;

export function applyDefaultConversationModel(modelId: string | null | undefined): void {
  writtenDefaultConversationModel = modelId || FALLBACK_DEFAULT_CONVERSATION_MODEL;
  // PAN-8044: the settings API returns the id as written; a new conversation starts on its successor.
  defaultConversationModel = settingModelId(writtenDefaultConversationModel);
}

/** The default as the settings hold it, also when that model is no longer offered. */
export function getWrittenDefaultConversationModel(): string {
  return writtenDefaultConversationModel;
}

export function getDefaultConversationModel(): string {
  return defaultConversationModel;
}

/** Reads the settings again, for a page without a model picker whose first read brought no model (PAN-8315). */
export async function readDefaultConversationModel(): Promise<string> {
  try {
    const settings = await readSettings();
    if (settings) applyDefaultConversationModel(settings.models.default_conversation_model);
  } catch {
    // Keep what is known.
  }
  return defaultConversationModel;
}

function readCachedSettings(): Partial<SettingsConfig> | null {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as Partial<SettingsConfig>;
  } catch {
    return null;
  }
}

export async function ensureDefaultConversationModel(): Promise<void> {
  if (!settingsRequest) {
    settingsRequest = (async () => {
      const cached = readCachedSettings();
      applyDefaultConversationModel(cached?.models?.default_conversation_model);

      try {
        const settings = await readSettings();
        if (settings) applyDefaultConversationModel(settings.models.default_conversation_model);
      } catch {
        // Keep cached or fallback default
      }
    })();
  }

  return settingsRequest;
}
