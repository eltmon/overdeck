/**
 * xAI models that only selected accounts can run (PAN-8565). The Settings pages
 * say the same note from `modelCatalog.ts`; model-places.test.ts compares them.
 * A key without access does not see the model in `GET /v1/models`.
 */
export const XAI_BETA_MODELS: Readonly<Record<string, string>> = {
  'grok-5-beta': 'Needs beta access from xAI',
};

/**
 * Why `model` is not available for the key that listed `listedIds`, or null.
 * Null also when there is no list to judge by.
 */
export function xaiNotAvailableReason(model: string, listedIds: readonly string[] | undefined): string | null {
  const note = XAI_BETA_MODELS[model];
  if (!note || !listedIds || listedIds.includes(model)) return null;
  return `Not available for this xAI key. ${note}: the model list of this key does not have ${model}.`;
}
