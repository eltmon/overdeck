import { isAntigravityModel } from '../../../../../lib/antigravity-models.js';
import { MODELS_BY_PROVIDER, type ModelDef } from './modelCatalog';

/**
 * PAN-7431: a provider's models that can run a session. Google lists only the ids
 * Antigravity serves; MODELS_BY_PROVIDER keeps the others, because saved values need a label.
 * Not in modelCatalog.ts: the mobile app loads that file and must not load src/lib.
 */
export function sessionModels(providerId: string): ModelDef[] {
  const models = MODELS_BY_PROVIDER[providerId]?.models ?? [];
  return providerId === 'google' ? models.filter((model) => isAntigravityModel(model.id)) : models;
}
