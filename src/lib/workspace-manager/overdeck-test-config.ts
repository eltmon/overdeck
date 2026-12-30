/**
 * PAN-8064: the texts of the `config.yaml` and `projects.yaml` that a workspace of Overdeck itself gets. A test home
 * can start from them. They are built from a list of what may go in: a list of what must stay out would miss the next
 * secret. Only plain data is written, because a comment can hold a key too.
 */
import { createHash } from 'node:crypto';
import { parse, stringify } from 'yaml';
import { isSecretSettingKey } from '../diagnostics/redact.js';
import { canonicalPathAsync } from '../projects/path-containment.js';
import { redactSensitiveText } from '../secret-redaction.js';

/** Never `user_access`: in the user's home it means nothing, in another home it hands over the user's tokens. */
const CONFIG_KEYS = [
  'models', 'workhorses', 'roles', 'conversations', 'tiered_execution', 'background_ai', 'planning', 'harnesses',
  'claude', 'codex', 'acp', 'terminal', 'resources', 'experimental', 'ui',
];
const PROJECT_KEYS = [
  'name', 'path', 'issue_prefix', 'issue_prefixes', 'github_repo', 'gitlab_repo', 'tracker', 'package_manager',
];
/** Maps whose values can be secrets under any name. */
const SECRET_MAPS = new Set(['env', 'headers', 'mcpServers', 'mcp_servers']);

const HEADER = '# Overdeck wrote this copy for tests. It holds no keys.\n';
const HASH_LINE = /^# sha256:([0-9a-f]{64})$/;

type Data = Record<string, unknown>;

function asMap(value: unknown): Data {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Data : {};
}

/** Also a secret that only its label shows, such as `X_TOKEN=value` in a command. */
const hasSecret = (text: string): boolean => redactSensitiveText(text) !== text;

/** `value` without its secrets; undefined when the value itself is one. */
function withoutSecrets(value: unknown, path: string): unknown {
  if (typeof value === 'string') return hasSecret(value) ? undefined : value;
  if (Array.isArray(value)) return value.map((entry) => withoutSecrets(entry, path)).filter((entry) => entry !== undefined);
  if (typeof value !== 'object' || value === null) return value;
  return pick(value as Data, Object.keys(value), path);
}

/** Of `source`, the entries named in `keys`, without secrets. */
function pick(source: Data, keys: string[], parent = ''): Data {
  const picked: Data = {};
  for (const key of keys) {
    const path = parent ? `${parent}.${key}` : key;
    if (!Object.hasOwn(source, key) || SECRET_MAPS.has(key) || isSecretSettingKey(path) || hasSecret(key)) continue;
    const value = withoutSecrets(source[key], path);
    if (value !== undefined) picked[key] = value;
  }
  return picked;
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** The second line is the hash of all bytes after it: how Overdeck knows its own unchanged copy again. */
function withHashLine(data: Data): string {
  const body = stringify(data);
  return `${HEADER}# sha256:${sha256(body)}\n${body}`;
}

/** Whether `text` is a copy that Overdeck wrote without secrets and nobody changed. */
export function isUnchangedTestCopy(text: string): boolean {
  if (!text.startsWith(HEADER)) return false;
  const end = text.indexOf('\n', HEADER.length);
  const hash = end < 0 ? undefined : HASH_LINE.exec(text.slice(HEADER.length, end))?.[1];
  return hash !== undefined && hash === sha256(text.slice(end + 1));
}

/** The `config.yaml` for tests, from the text of the user's. */
export function testConfigYaml(source: string): string {
  return withHashLine(pick(asMap(parse(source)), CONFIG_KEYS));
}

/** The `projects.yaml` for tests, from the text of the user's: only the project at `projectPath`. */
export async function testProjectsYaml(source: string, projectPath: string): Promise<string> {
  const wanted = await canonicalPathAsync(projectPath);
  const projects: Data = {};
  for (const [key, value] of Object.entries(asMap(asMap(parse(source)).projects))) {
    const project = asMap(value);
    if (typeof project.path !== 'string' || await canonicalPathAsync(project.path) !== wanted) continue;
    projects[key] = pick(project, PROJECT_KEYS);
  }
  return withHashLine({ projects });
}
