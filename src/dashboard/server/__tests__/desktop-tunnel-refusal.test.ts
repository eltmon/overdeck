import { createServer, type Server } from 'node:http';

import { afterEach, describe, expect, it } from 'vitest';

import { refusalMessage, TUNNEL_OFF_MESSAGE } from '../../../../apps/desktop/src/browser/local-preview-window.js';
import { probeDoor, TunnelRefusedError } from '../../../../apps/desktop/src/browser/loopback-tunnel.js';
import { rejectUpgradeJson } from '../ws-forward.js';

// PAN-6050 review: the desktop reads the preview tunnel door's real refusal body
// (`{ error: <sentence>, code }` from rejectUpgradeJson), so wi-18.ac3's sentence shows.

let server: Server | undefined;
afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

async function doorRefusing(body: { error: string; code: string }): Promise<string> {
  server = createServer();
  server.on('upgrade', (_request, socket) => rejectUpgradeJson(socket, 403, body));
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

describe('desktop reading the door refusal', () => {
  it('maps 403 tunnel_disabled to the turned-off sentence in the preview window (wi-18.ac3)', async () => {
    const baseUrl = await doorRefusing({ error: 'Acme IT turned off the preview tunnel on this machine.', code: 'tunnel_disabled' });
    const failure = await probeDoor({ baseUrl, token: 't' }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(TunnelRefusedError);
    expect(failure).toMatchObject({ code: 'tunnel_disabled', message: 'Acme IT turned off the preview tunnel on this machine.' });
    expect(refusalMessage(failure)).toBe(TUNNEL_OFF_MESSAGE);
  });

  it('keeps other refusal codes and their sentences', async () => {
    const baseUrl = await doorRefusing({ error: "Only a person's dashboard session or paired device can open the preview tunnel.", code: 'person_only' });
    const failure = await probeDoor({ baseUrl, token: 't' }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 'person_only', message: "Only a person's dashboard session or paired device can open the preview tunnel." });
    expect(refusalMessage(failure)).toContain("Only a person's dashboard session");
  });
});
