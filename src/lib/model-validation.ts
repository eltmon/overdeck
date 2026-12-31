
import { isGatewayModel, parseGatewayModel } from './fleet/gateway-model-id.js';
import { apiLaunchModelId } from './model-context-windows.js';
import { launchModelId } from './model-retirements.js';

export { adoptsSuccessor, chosenModelId, launchModelId } from './model-retirements.js';

export const MODEL_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._:/@-]|\[|\]){0,127}$/;

/** The validated id a launch uses. A retired id becomes its successor here (PAN-8044): every agent launch goes through it before the harness policy. */
export function normalizeModelOverride(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new Error('model must be a string.');
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (!MODEL_ID_PATTERN.test(trimmed)) {
    throw new Error('model must match [A-Za-z0-9._:/@-] plus square brackets, with 1-128 characters and no whitespace or shell metacharacters.');
  }
  if (isGatewayModel(trimmed) && !parseGatewayModel(trimmed)) {
    throw new Error('a gateway model must be custom:<gateway name>/<model id>, for example custom:acme/vendor/model.');
  }
  return launchModelId(trimmed);
}

export function requireModelOverride(value: unknown): string {
  const model = normalizeModelOverride(value);
  if (!model) {
    throw new Error('model is required');
  }
  return model;
}

export function shellQuoteModelId(model: string): string {
  const normalized = requireModelOverride(model);
  // Overdeck-side context-variant suffixes (e.g. gpt-5.6-sol[372k]) exist only
  // for pins and pickers — no harness CLI or backend knows them, so every
  // command builder gets the base API id here, the single launch-arg door.
  const launchId = apiLaunchModelId(normalized);
  return `'${launchId.replace(/'/g, `'\\''`)}'`;
}
