/**
 * PAN-5695: how `GET /api/settings` shows a stored secret (a provider API key or a tracker token)
 * without returning it, and how a save recognises that it was left unchanged.
 *
 * A stored secret is shown as SECRET_MASK followed by its last four characters (none when the
 * secret is shorter than 16 characters). A whole environment reference (`$OPENAI_API_KEY`) is not
 * a secret and is shown as is. A save that sends back exactly that shape (SECRET_MASK plus at most
 * four characters) keeps the stored value; any other value that contains the mask character is an
 * edited mask and is refused, so a key typed after the mask is never silently dropped.
 */
export const SECRET_MASK_CHAR = '•';
export const SECRET_MASK = SECRET_MASK_CHAR.repeat(8);
const SHOW_TAIL_FROM_LENGTH = 16;

/** A whole environment reference (`$VAR` or `${VAR}`), which is shown as written. */
// Uppercase only, as resolveEnvVar (config-yaml/merge.ts) resolves: `$myLiteral` is a literal secret, so it is masked.
const ENV_REFERENCE = /^\$(?:[A-Z_][A-Z0-9_]*|\{[A-Z_][A-Z0-9_]*\})$/;

/** True for a whole environment reference (`$VAR` or `${VAR}`). */
export function isEnvReference(value: unknown): value is string {
  return typeof value === 'string' && ENV_REFERENCE.test(value);
}

/**
 * PAN-5738: the secrets config.yaml holds as whole `$VAR` references (the resolved config replaces
 * a set reference with its value). Shown as written, and written back for an unchanged secret.
 */
export interface SecretReferences {
  apiKeys?: object;
  trackerKeys?: object;
}

/** The masked form of `value`; empty and missing values and whole `$VAR` references are returned as they are. */
export function maskSecret(value: string | undefined): string | undefined {
  if (!value || ENV_REFERENCE.test(value)) return value;
  return SECRET_MASK + (value.length >= SHOW_TAIL_FROM_LENGTH ? value.slice(-4) : '');
}

/** True for exactly the shape maskSecret produces: SECRET_MASK plus at most four characters. */
export function isSecretMask(value: unknown): value is string {
  return typeof value === 'string'
    && value.startsWith(SECRET_MASK)
    && value.length <= SECRET_MASK.length + 4
    && !value.slice(SECRET_MASK.length).includes(SECRET_MASK_CHAR);
}

/** True for a value that contains the mask character but is not an unchanged mask: an edited mask. */
export function isEditedSecretMask(value: unknown): boolean {
  return typeof value === 'string' && value.includes(SECRET_MASK_CHAR) && !isSecretMask(value);
}

/**
 * The Settings inputs show a stored secret as its mask. The first edit replaces the mask: typing
 * after it starts a new value with the typed text, deleting any of it clears the field, and a
 * paste over it is the pasted value. A field that is not masked changes as usual.
 */
export function nextSecretInput(current: string | undefined, next: string): string {
  if (!isSecretMask(current)) return next;
  if (next.startsWith(current)) return next.slice(current.length);
  if (next.includes(SECRET_MASK_CHAR)) return '';
  return next;
}

/*
 * The secret fields of the API settings document (used by src/lib/settings-api.ts and the
 * settings routes). Fail closed: every `api_keys` entry is a secret, and every `tracker_keys`
 * entry except NON_SECRET_TRACKER_FIELDS. GET masks them (maskSettingsSecrets); every save
 * restores an unchanged mask to the stored value inside the write turn (restoreMaskedSecrets),
 * and a mask with nothing stored writes nothing; an edited mask is refused (editedSecretMaskErrors).
 */

/** Tracker settings that are not secrets: shown as they are. */
export const NON_SECRET_TRACKER_FIELDS: ReadonlySet<string> = new Set(['jira_email', 'jira_base_url']);

type SecretMap = Partial<Record<string, string>>;

interface SecretFields {
  api_keys: object;
  tracker_keys?: object;
}

function mapSecrets(map: object | undefined, isSecret: (key: string) => boolean, fn: (key: string, value: string | undefined) => string | undefined): SecretMap | undefined {
  if (!map) return undefined;
  const out: SecretMap = {};
  for (const [key, value] of Object.entries(map as SecretMap)) {
    const next = isSecret(key) ? fn(key, value) : value;
    if (next !== undefined) out[key] = next;
  }
  return out;
}

const allSecret = (): boolean => true;
/** `map[key]` only for an own property, so `__proto__` or `constructor` never reads the prototype. */
const ownValue = (map: SecretMap, key: string): string | undefined => (Object.hasOwn(map, key) ? map[key] : undefined);

/** The `tracker_keys` names the settings API accepts. */
export const TRACKER_KEY_FIELDS: ReadonlySet<string> = new Set(['linear', 'github', 'gitlab', 'rally', 'jira', 'jira_email', 'jira_base_url']);

/** One error per `tracker_keys` name the settings API does not know. */
export function unknownTrackerKeyErrors(settings: { tracker_keys?: object }): string[] {
  return Object.keys(settings.tracker_keys ?? {}).filter((key) => !TRACKER_KEY_FIELDS.has(key)).map((key) => `Unknown tracker key: tracker_keys.${key}`);
}
const trackerSecret = (key: string): boolean => !NON_SECRET_TRACKER_FIELDS.has(key);

/**
 * A copy of `settings` with every secret masked. A secret config.yaml holds as a whole `$VAR`
 * reference (`references`) is shown as that reference instead of its resolved value.
 */
export function maskSettingsSecrets<T extends SecretFields>(settings: T, references: SecretReferences = {}): T {
  const apiRefs = (references.apiKeys ?? {}) as SecretMap;
  const trackerRefs = (references.trackerKeys ?? {}) as SecretMap;
  const show = (refs: SecretMap) => (key: string, value: string | undefined) => {
    const reference = ownValue(refs, key);
    return isEnvReference(reference) ? reference : maskSecret(value);
  };
  return {
    ...settings,
    api_keys: mapSecrets(settings.api_keys, allSecret, show(apiRefs)) ?? {},
    ...(settings.tracker_keys ? { tracker_keys: mapSecrets(settings.tracker_keys, trackerSecret, show(trackerRefs)) } : {}),
  } as T;
}

/**
 * A copy of `settings` ready to save:
 * - a secret config.yaml holds as a whole `$VAR` reference stays that reference when the save
 *   sends its mask or its resolved value (PAN-5738: the save did not change it);
 * - any other unchanged mask becomes the stored value, or is dropped when nothing is stored.
 * `stored` holds the resolved values; `references` the raw references.
 */
export function restoreMaskedSecrets<T extends SecretFields>(
  settings: T,
  stored: { apiKeys?: object; trackerKeys?: object },
  references: SecretReferences = {},
): T {
  const restore = (storedMap: SecretMap, refs: SecretMap) => (key: string, value: string | undefined) => {
    const reference = ownValue(refs, key);
    const storedValue = ownValue(storedMap, key);
    if (isEnvReference(reference) && (isSecretMask(value) || value === storedValue)) return reference;
    return isSecretMask(value) ? storedValue : value;
  };
  const storedApi = (stored.apiKeys ?? {}) as SecretMap;
  const storedTracker = (stored.trackerKeys ?? {}) as SecretMap;
  return {
    ...settings,
    api_keys: mapSecrets(settings.api_keys, allSecret, restore(storedApi, (references.apiKeys ?? {}) as SecretMap)) ?? {},
    ...(settings.tracker_keys
      ? { tracker_keys: mapSecrets(settings.tracker_keys, trackerSecret, restore(storedTracker, (references.trackerKeys ?? {}) as SecretMap)) }
      : {}),
  } as T;
}

/** One error per secret whose value is an edited mask (the mask character plus other text). */
export function editedSecretMaskErrors(settings: Partial<SecretFields>): string[] {
  const errors: string[] = [];
  for (const [block, map] of [['api_keys', settings.api_keys], ['tracker_keys', settings.tracker_keys]] as const) {
    for (const [key, value] of Object.entries((map ?? {}) as SecretMap)) {
      if (isEditedSecretMask(value)) errors.push(`${block}.${key} still contains the masked value; clear the field and enter the whole key`);
    }
  }
  return errors;
}

/**
 * The key a key-test endpoint should use: the stored key when the client sent back the mask,
 * otherwise the key it sent. Null for an edited mask, or a mask with nothing stored.
 */
export function resolveSecretInput(sent: string, stored: string | undefined): string | null {
  if (isSecretMask(sent)) return stored ?? null;
  if (isEditedSecretMask(sent)) return null;
  return sent;
}
