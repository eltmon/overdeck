/** PAN-8044: which stored choice a draft's model stands in for, when that choice is no longer offered. */
import { launchModelId, settingModelId } from '../../../../../lib/model-retirements.js';
import { getWrittenDefaultConversationModel } from './defaultConversationModel';

/** The browser's last picked conversation model. */
export const MODEL_STORAGE_KEY = 'conv-composer-model';

function storedPick(): string | null {
  try {
    return localStorage.getItem(MODEL_STORAGE_KEY);
  } catch {
    return null;
  }
}

/**
 * The retired id behind `draftModel`: the browser's last pick, else the default of the settings.
 * Null when the draft's model is the user's own live pick.
 */
export function retiredChoiceBehind(draftModel: string): string | null {
  const stored = storedPick();
  if (!draftModel || stored === draftModel) return null;
  if (stored && launchModelId(stored) === draftModel) return stored;
  const written = getWrittenDefaultConversationModel();
  return written !== draftModel && settingModelId(written) === draftModel ? written : null;
}
