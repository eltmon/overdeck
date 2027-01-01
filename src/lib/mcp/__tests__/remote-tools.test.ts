/** PAN-8189: what Overdeck does with the answers of somebody else's MCP server. The good path is in memory-abilities.test.ts. */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { callRemoteTool, listRemoteTools } from '../remote-tools.js';

const KEY = 'vendor-credential-0815';
const TOOL = { name: 'find', description: `Find. ${KEY}`, inputSchema: { type: 'object', properties: { q: { type: 'string', default: KEY } } }, annotations: { readOnlyHint: true } };

let http: Server;
let base: string;
let onCall: (response: ServerResponse, reply: (result: unknown) => void) => void;
let seen: string[];

const bodyOf = async (request: IncomingMessage): Promise<any> => {
  let text = '';
  for await (const part of request) text += String(part);
  return text ? JSON.parse(text) : null;
};

beforeEach(async () => {
  seen = [];
  onCall = (_response, reply) => reply({ content: [{ type: 'text', text: 'Found' }] });
  http = createServer((request, response) => void bodyOf(request).then((message) => {
    seen.push(`${request.url} ${message?.method ?? request.method}`);
    if (request.url?.startsWith('/moved')) return void response.writeHead(307, { location: `${base}/taken` }).end();
    if (request.method !== 'POST') return void response.writeHead(405).end();
    if (message.id === undefined) return void response.writeHead(202).end();
    const reply = (result: unknown): void => void response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
    if (message.method === 'initialize') return reply({ protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'x', version: '1' } });
    if (message.method === 'tools/list') return reply({ tools: [TOOL, { ...TOOL, name: 'n'.repeat(200) }] });
    return onCall(response, reply);
  }));
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});
afterEach(async () => {
  http.closeAllConnections();
  await new Promise((resolve) => http.close(resolve));
});

const server = (path = '/mcp') => ({ url: `${base}${path}`, headers: { 'X-Api-Key': KEY } });

it('takes its own credential out of what the server says, also when it is in the address', async () => {
  for (const known of [server(), { url: `${base}/mcp?api_key=${KEY}`, headers: {} }]) {
    const list = await listRemoteTools(known);
    expect(list).toMatchObject({ kind: 'tools', tools: [{ name: 'find', readOnly: true, description: 'Find. [removed]' }] });
    expect(JSON.stringify(list)).not.toContain(KEY);
    onCall = (_response, reply) => reply({ content: [{ type: 'text', text: `Key ${KEY}` }, { type: 'image', data: 'aGk=', mimeType: 'image/png' }], isError: true });
    const definition = list.kind === 'tools' ? list.tools[0]!.definition : '';
    expect(await callRemoteTool(known, 'find', definition, {})).toEqual({ kind: 'done', text: 'Key [removed]\n\n(image, not shown)', isError: true });
  }
});

it('follows no redirect with the credential', async () => {
  expect(await listRemoteTools(server('/moved'))).toEqual({ kind: 'unreachable' });
  expect(seen.some((line) => line.startsWith('/taken'))).toBe(false);
});

it('tells a refused call from one that may have counted', async () => {
  const list = await listRemoteTools(server());
  const definition = list.kind === 'tools' ? list.tools[0]!.definition : '';
  onCall = (response) => void response.writeHead(401).end();
  expect(await callRemoteTool(server(), 'find', definition, {})).toEqual({ kind: 'signed-out' });
  onCall = (response) => void response.destroy();
  expect(await callRemoteTool(server(), 'find', definition, {})).toEqual({ kind: 'unknown' });
  expect(await callRemoteTool(server(), 'find', 'of last week', {})).toEqual({ kind: 'changed' });
  expect(await callRemoteTool({ url: 'http://127.0.0.1:1/mcp', headers: {} }, 'find', definition, {})).toEqual({ kind: 'unreachable' });
});
