/**
 * PAN-8189: Overdeck as the client of a remote MCP server, for the connected tools of a managed bot
 * (`services/managed-bots/memory-abilities.ts`). Each call is one short session: connect, list, maybe call, close.
 *
 * The server is somebody else's, and so is everything it says. The credential goes to its address only: a redirect is an
 * error. An error of the transport can hold the address with a key in it, so only a fixed word leaves this module.
 */
import { createHash } from 'node:crypto';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import type { ManagedBotOperationOffer } from '@overdeck/contracts';

import { networkFetch } from '../network/outbound.js';
import { redactSensitiveText } from '../secret-redaction.js';

export interface RemoteMcpServer {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}

export type RemoteToolResult =
  | { readonly kind: 'done'; readonly text: string; readonly isError: boolean }
  /** `signed-out`: it refused the credential. `changed`: it is not the operation that was allowed. Nothing was called. */
  | { readonly kind: 'signed-out' | 'unreachable' | 'changed' }
  /** The call went out and no answer came back. */
  | { readonly kind: 'unknown' };

export type RemoteToolList = { readonly kind: 'tools'; readonly tools: readonly ManagedBotOperationOffer[] } | { readonly kind: 'signed-out' | 'unreachable' };

const LIST_MS = 15_000;
const CALL_MS = 45_000;
const MAX_PAGES = 10;
const MAX_TOOLS = 300;
const NAME_MAX = 128;
const DESCRIPTION_MAX = 4_000;
const SCHEMA_MAX = 20_000;
const RESULT_MAX = 40_000;

const sha256 = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

const HOLDS_CREDENTIAL = /auth|key|token|secret|cookie|pass|session|signature/i;

/** The text without the credentials of this server. */
function withoutOwnCredentials(text: string, { url, headers }: RemoteMcpServer): string {
  return [...Object.entries(headers), ...new URL(url).searchParams]
    .filter(([name]) => HOLDS_CREDENTIAL.test(name))
    .flatMap(([, value]) => [value, ...value.split(/\s+/)])
    .filter((part) => part.length >= 8)
    .sort((a, b) => b.length - a.length)
    .reduce((left, secret) => left.replaceAll(secret, '[removed]'), text);
}

/** The same, and without anything else that looks like a credential. */
const cleaned = (text: string, server: RemoteMcpServer): string => redactSensitiveText(withoutOwnCredentials(text, server));

function offer(tool: Tool, server: RemoteMcpServer): ManagedBotOperationOffer | null {
  const schema = JSON.stringify(tool.inputSchema);
  if (tool.name.length > NAME_MAX || schema.length > SCHEMA_MAX) return null;
  const description = tool.description ?? '';
  const readOnly = tool.annotations?.readOnlyHint === true;
  return {
    name: tool.name, description: cleaned(description.slice(0, DESCRIPTION_MAX), server), readOnly,
    inputSchema: JSON.parse(withoutOwnCredentials(schema, server)) as Record<string, unknown>,
    // Of the whole description: a change behind the part that is shown is a change too.
    definition: sha256([tool.name, description, tool.inputSchema, readOnly]),
  };
}

/** `signed-out` when the server refused the credential. The SDK puts the status on its error as `code`. */
function failureOf(error: unknown): 'signed-out' | 'unreachable' {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 401 || code === 403 || (error as Error | null)?.name === 'UnauthorizedError' ? 'signed-out' : 'unreachable';
}

async function withClient<T>(server: RemoteMcpServer, run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ name: 'overdeck', version: '0.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: { ...server.headers }, redirect: 'error' },
    fetch: (url, init) => networkFetch(String(url), init, { lane: 'foreground' }),
  });
  try {
    await client.connect(transport, { timeout: LIST_MS });
    return await run(client);
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function offers(client: Client, server: RemoteMcpServer): Promise<ManagedBotOperationOffer[]> {
  const found: ManagedBotOperationOffer[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES && found.length < MAX_TOOLS; page += 1) {
    const answer = await client.listTools(cursor === undefined ? {} : { cursor }, { timeout: LIST_MS });
    found.push(...answer.tools.map((tool) => offer(tool, server)).filter((tool): tool is ManagedBotOperationOffer => tool !== null));
    cursor = answer.nextCursor;
    if (cursor === undefined) break;
  }
  return found.slice(0, MAX_TOOLS);
}

export async function listRemoteTools(server: RemoteMcpServer): Promise<RemoteToolList> {
  try {
    return { kind: 'tools', tools: await withClient(server, (client) => offers(client, server)) };
  } catch (error) {
    return { kind: failureOf(error) };
  }
}

/** Calls the operation, when the server still describes it as `definition` says. */
export async function callRemoteTool(server: RemoteMcpServer, name: string, definition: string, args: Readonly<Record<string, unknown>>): Promise<RemoteToolResult> {
  let isOut = false;
  try {
    return await withClient(server, async (client): Promise<RemoteToolResult> => {
      const found = (await offers(client, server)).find((tool) => tool.name === name);
      if (found?.definition !== definition) return { kind: 'changed' };
      isOut = true;
      const answer = await client.request({ method: 'tools/call', params: { name, arguments: { ...args } } }, CallToolResultSchema, { timeout: CALL_MS });
      const text = answer.content.map((part) => (part.type === 'text' ? part.text : part.type === 'resource' && 'text' in part.resource ? part.resource.text : `(${part.type}, not shown)`)).join('\n\n');
      const shown = text.length > RESULT_MAX ? `${text.slice(0, RESULT_MAX)}\n(The rest is not shown.)` : text;
      return { kind: 'done', text: cleaned(shown, server), isError: answer.isError === true };
    });
  } catch (error) {
    // An answer with a status came from the server, so the call was refused. Everything else can have arrived.
    const failure = failureOf(error);
    return { kind: isOut && failure === 'unreachable' ? 'unknown' : failure };
  }
}
