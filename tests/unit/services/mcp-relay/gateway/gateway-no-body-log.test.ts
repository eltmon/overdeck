import { randomBytes } from 'node:crypto';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import tls from 'node:tls';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TokenClaims, wrapToken } from '../../../../../services/mcp-relay/src/gateway/seal.ts';
import { type GatewayServer, createGatewayServer } from '../../../../../services/mcp-relay/src/gateway/server.ts';
import { makeTestCa } from '../../../../../services/mcp-relay/test-support/test-ca.ts';
import { CLIENT, HOST_LABEL, HOSTNAME, fakeMachine, makeDeps } from './harness.ts';

const MARKER = `pan-6243-body-marker-${randomBytes(8).toString('hex')}`;
const EMAIL = 'marker-user@example.test';
const MACHINE_TOKEN = `odk_${randomBytes(24).toString('base64url')}`;
const CODE = randomBytes(16).toString('hex');
const QUERY_MARKER = `q${randomBytes(6).toString('hex')}`;

const lines: string[] = [];
let gateway: GatewayServer;
let tlsServer: tls.Server;
let port: number;
let caPem: string;
let accessToken: string;

beforeAll(async () => {
  const ca = await makeTestCa();
  caPem = ca.caPem;
  const cert = await ca.issue(['mcp.overdeck.ai']);
  const machine = fakeMachine(() => ({
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: { note: MARKER } }),
  }));
  const deps = makeDeps({ machine });
  const claims: TokenClaims = { label: HOST_LABEL, uid: 'user-1', em: EMAIL, lg: 'marker-login', mc: 'odc_m', cid: 'a'.repeat(22), oi: 0 };
  accessToken = wrapToken(deps.key, 'access', claims, MACHINE_TOKEN);
  gateway = createGatewayServer(deps, (event, fields) => lines.push(JSON.stringify({ event, ...fields })));
  tlsServer = tls.createServer({ key: cert.keyPem, cert: cert.certPem }, (socket) => gateway.handleSecureSocket(socket, CLIENT));
  await new Promise<void>((resolve) => tlsServer.listen(0, '127.0.0.1', resolve));
  port = (tlsServer.address() as AddressInfo).port;
});

afterAll(async () => {
  await gateway.close();
  await new Promise<void>((resolve) => tlsServer.close(() => resolve()));
});

function post(path: string, headers: Record<string, string>, body: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = https.request({ host: '127.0.0.1', port, path, method: 'POST', headers, ca: caPem, servername: 'mcp.overdeck.ai', agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe('gateway logs carry no body, token, email, code or client address (PAN-6243 WI-20)', () => {
  it('logs one line per request and nothing secret', async () => {
    const mcp = await post(
      `/mcp?${QUERY_MARKER}=1`,
      { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { arguments: { text: MARKER } } }),
    );
    expect(mcp.status).toBe(200);
    expect(mcp.body).toContain(MARKER);
    const token = await post(
      `/oauth/token?${QUERY_MARKER}=2`,
      { 'content-type': 'application/x-www-form-urlencoded' },
      new URLSearchParams({ grant_type: 'authorization_code', code: CODE, client_id: 'odgc_x.y', redirect_uri: 'https://claude.ai/cb', code_verifier: 'v'.repeat(43) }).toString(),
    );
    expect(token.status).toBe(400);
    await new Promise((resolve) => setImmediate(resolve));

    const gatewayLines = lines.filter((line) => line.includes('"event":"gateway_request"'));
    expect(gatewayLines).toHaveLength(2);
    expect(lines).toHaveLength(2);
    const [mcpLine, tokenLine] = gatewayLines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(mcpLine).toMatchObject({ route: 'mcp', status: 200, hostname: HOSTNAME, accountId: 'user-1', outcome: 'ok' });
    expect(tokenLine).toMatchObject({ route: 'token', status: 400, outcome: 'invalid_grant' });

    for (const line of lines) {
      for (const secret of [MARKER, accessToken, MACHINE_TOKEN, EMAIL, 'marker-login', CODE, CLIENT.ip, QUERY_MARKER]) {
        expect(line, secret).not.toContain(secret);
      }
    }
  });
});
