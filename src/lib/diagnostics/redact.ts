/**
 * Redaction for `pan diagnose` bundles (PAN-4643 FR-6, FR-7, D13).
 *
 * `redactConfigYaml` runs a line-based, key-name pass over YAML config before
 * the shape-based `redactSensitiveText` (src/lib/secret-redaction.ts) runs,
 * because `LABELLED_SECRET_PATTERN` there requires a word boundary after the
 * key name and so misses `linear_api_key:` / `github_token:` style keys.
 */

import { redactSensitiveText } from '../secret-redaction.js';

const YAML_KEY_LINE = /^(\s*(?:-\s+)?)(["']?)([A-Za-z0-9_.-]+)\2(\s*:\s*)(.*)$/;
const BLOCK_SCALAR_INDICATOR = /^[|>][-+\d]*\s*$/;
const SECRET_KEY_SUBSTRINGS = [
  'api_key',
  'apikey',
  'api-key',
  'read_key',
  'token',
  'secret',
  'password',
  'passwd',
  'credential',
  'private_key',
  'private-key',
  'cookie',
];

/** True when a config key name looks like it holds a secret (also used by PAN-4651 Compare settings). */
export function isSecretKeyName(key: string): boolean {
  const lower = key.toLowerCase();
  return SECRET_KEY_SUBSTRINGS.some((substring) => lower.includes(substring));
}

/** PAN-5695: every `tracker_keys` entry is a secret except these. */
const NON_SECRET_TRACKER_SETTINGS = new Set(['tracker_keys.jira_email', 'tracker_keys.jira_base_url']);

/** PAN-5739: secrets whose names don't look like one. Anyone who knows the ntfy topic can read its notifications. */
const SECRET_SETTINGS = new Set(['push.ntfy.topic']);

/** True when a dotted config.yaml key holds a secret: Compare settings and `pan diagnose` share this rule. */
export function isSecretSettingKey(key: string): boolean {
  if (SECRET_SETTINGS.has(key)) return true;
  if (key.startsWith('tracker_keys.')) return !NON_SECRET_TRACKER_SETTINGS.has(key);
  return key.startsWith('api_keys.') || key.split('.').some((segment) => isSecretKeyName(segment));
}

/** Keys whose children include a secret path, so an inline flow map under one is redacted whole. */
const SECRET_PARENT_PATHS = new Set(['api_keys', 'tracker_keys', 'push', 'push.ntfy']);

function isRedactableValue(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed === '') return false;
  if (trimmed.startsWith('$')) return false;
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return false;
  if (/^(true|false|null|~)$/i.test(trimmed)) return false;
  return true;
}

function lineIndent(line: string): number {
  return line.match(/^(\s*)/)?.[1].length ?? 0;
}

export function redactConfigYaml(text: string): string {
  const lines = text.split('\n');
  const result: string[] = [];
  let blockIndent: number | null = null;
  // The mapping keys enclosing the current line, by indent, so `tracker_keys.linear` is judged
  // by its dotted path as well as by its own name.
  const parents: Array<{ indent: number; key: string }> = [];

  for (const line of lines) {
    if (blockIndent !== null) {
      if (line.trim() === '' || lineIndent(line) > blockIndent) {
        continue;
      }
      blockIndent = null;
    }

    const match = line.match(YAML_KEY_LINE);
    if (match) {
      const [, prefix, quote, key, sep, rawValue] = match;
      const indent = prefix.length;
      while (parents.length > 0 && parents[parents.length - 1]!.indent >= indent) parents.pop();
      const path = [...parents.map((parent) => parent.key), key].join('.');
      if (rawValue.trim() === '' || rawValue.trim().startsWith('#')) parents.push({ indent, key });
      // A flow map or list (`tracker_keys: {linear: …}`) holds its children on this one line.
      const flowUnderSecretParent = SECRET_PARENT_PATHS.has(path) && /^[{[]/.test(rawValue.trim());
      if (isSecretKeyName(key) || isSecretSettingKey(path) || flowUnderSecretParent) {
        const value = rawValue.trim();
        if (BLOCK_SCALAR_INDICATOR.test(value)) {
          result.push(`${prefix}${quote}${key}${quote}${sep}[REDACTED]`);
          blockIndent = lineIndent(line);
          continue;
        }
        if (isRedactableValue(value)) {
          result.push(`${prefix}${quote}${key}${quote}${sep}[REDACTED]`);
          continue;
        }
      }
    }

    result.push(line);
  }

  return result.join('\n');
}

/** PAN-5701: a smee.io channel URL is a capability (anyone holding it reads and replays webhook deliveries). */
const SMEE_CHANNEL_URL = /https?:\/\/(?:www\.)?smee\.io\/[A-Za-z0-9_-]+/gi;

export function redactBundleText(text: string, options: { kind: 'text' | 'config'; home?: string }): string {
  const afterKeyName = options.kind === 'config' ? redactConfigYaml(text) : text;
  const afterShapes = redactSensitiveText(afterKeyName).replace(SMEE_CHANNEL_URL, 'https://smee.io/[REDACTED]');
  return options.home ? afterShapes.split(options.home).join('~') : afterShapes;
}

export function countRedactions(text: string): number {
  const marker = '[REDACTED';
  let count = 0;
  let index = 0;
  for (;;) {
    const found = text.indexOf(marker, index);
    if (found === -1) break;
    count++;
    index = found + marker.length;
  }
  return count;
}
