/**
 * The id of a model behind a custom OpenAI-compatible gateway (PAN-8204):
 * `custom:<gateway>/<model id>`. The gateway's own id follows the first slash
 * unchanged, so `custom:acme/vendor/nested/model` asks `acme` for
 * `vendor/nested/model`. The prefix keeps these ids apart from OpenRouter,
 * Groq and Nous ids, which also hold slashes.
 *
 * The dashboard page loads this file: import nothing.
 */
const GATEWAY_MODEL_PREFIX = 'custom:';

/** Lowercase letters, digits and single hyphens, so that each name gives its own key reference. */
export const GATEWAY_NAME_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
export const GATEWAY_NAME_MAX_LENGTH = 32;

export interface GatewayModelRef {
  gateway: string;
  /** The id the gateway knows. */
  modelId: string;
}

export function isGatewayModel(model: string): boolean {
  return model.startsWith(GATEWAY_MODEL_PREFIX);
}

export function gatewayModelId(gateway: string, modelId: string): string {
  return `${GATEWAY_MODEL_PREFIX}${gateway}/${modelId}`;
}

/** The gateway as a provider in a harness registry, a transcript and the cost ledger. No built-in provider id starts with `custom-`. */
export function gatewayProviderId(gateway: string): string {
  return `custom-${gateway}`;
}

/** The gateway of a provider id that `gatewayProviderId` made, or null. */
export function gatewayOfProviderId(providerId: string): string | null {
  if (!providerId.startsWith('custom-')) return null;
  const name = providerId.slice('custom-'.length);
  return name.length <= GATEWAY_NAME_MAX_LENGTH && GATEWAY_NAME_PATTERN.test(name) ? name : null;
}

/** The gateway and its own model id, or null when `model` is no well-formed gateway model id. */
export function parseGatewayModel(model: string): GatewayModelRef | null {
  if (!isGatewayModel(model)) return null;
  const rest = model.slice(GATEWAY_MODEL_PREFIX.length);
  const slash = rest.indexOf('/');
  if (slash < 1) return null;
  const gateway = rest.slice(0, slash);
  const modelId = rest.slice(slash + 1);
  if (gateway.length > GATEWAY_NAME_MAX_LENGTH || !GATEWAY_NAME_PATTERN.test(gateway)) return null;
  // An empty or dot segment would change the request path of a gateway that puts the id in it.
  if (modelId.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) return null;
  return { gateway, modelId };
}
