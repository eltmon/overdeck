/**
 * PAN-8197: the MCP servers that Claude Code has on this computer for all projects (`mcpServers` in `~/.claude.json`). The operator can
 * attach one of them to a managed bot. Overdeck reads the file at each use and keeps no copy: a key that is changed or removed there
 * counts here at once. Only Overdeck calls the server; the bot and the pages never see its arguments, variables or headers.
 */
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

import type { ManagedBotHostServer } from '@overdeck/contracts';

import type { CallableMcpServer } from './remote-tools.js';

export interface HostServer extends ManagedBotHostServer {
  readonly server: CallableMcpServer;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isTexts = (value: unknown): value is Record<string, string> => isObject(value) && Object.values(value).every((entry) => typeof entry === 'string');

/** The server, or why it cannot be used. */
function serverFrom(name: string, value: unknown): HostServer | string {
  if (!isObject(value)) return 'its entry cannot be read';
  const { type, url, headers = {}, command, args = [], env = {} } = value;
  // Claude Code fills these in from its own variables, and Overdeck does not know them.
  if (/\$\{/.test(JSON.stringify(value))) return 'it takes a variable of the terminal. Write the value itself into ~/.claude.json';
  if (typeof url === 'string') {
    if (type === 'sse') return 'it uses the older SSE connection. A bot needs a server with streamable HTTP';
    const isLocal = URL.canParse(url) && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname);
    if (!URL.canParse(url) || (new URL(url).protocol !== 'https:' && !isLocal) || !isTexts(headers)) return 'its address is not https, or its headers cannot be read';
    return { name, kind: 'web', target: new URL(url).host, server: { url, headers } };
  }
  if (typeof command !== 'string' || command === '' || !Array.isArray(args) || !args.every((arg) => typeof arg === 'string') || !isTexts(env)) return 'its entry cannot be read';
  return { name, kind: 'program', target: basename(command), server: { command, args, env } };
}

/** What is there now, and why others cannot be used. Never says a value. */
export async function hostServers(): Promise<{ readonly servers: readonly HostServer[]; readonly problems: readonly string[] }> {
  let config: unknown;
  try {
    config = JSON.parse(await readFile(join(homedir(), '.claude.json'), 'utf8'));
  } catch (error) {
    return { servers: [], problems: (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : ['The MCP servers of this computer cannot be read from ~/.claude.json.'] };
  }
  const entries = isObject(config) && isObject(config['mcpServers']) ? Object.entries(config['mcpServers']) : [];
  const servers: HostServer[] = [];
  const problems: string[] = [];
  for (const [name, value] of entries) {
    // Overdeck's own server would let a bot around the fence of its session.
    if (name === 'overdeck') continue;
    const server = /^[\w.-]{1,64}$/.test(name) ? serverFrom(name, value) : 'its name has other characters than letters, digits, dots, hyphens and underscores';
    if (typeof server === 'string') problems.push(`MCP server ${name.replace(/[^\w.-]/g, '?').slice(0, 64)} of this computer: ${server}.`);
    else servers.push(server);
  }
  return { servers, problems };
}
