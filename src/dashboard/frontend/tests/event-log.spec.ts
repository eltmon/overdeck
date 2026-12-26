import type { AddressInfo } from 'node:net';
import { test, expect } from '@playwright/test';
import { WebSocketServer } from 'ws';
import { createEventLog, recordFrames } from './fixtures/event-log.js';

test('until resolves with a logged entry, else with the first later match', async () => {
  const log = createEventLog<string>();
  log.push('a');
  expect(await log.until((entry) => entry === 'a')).toBe('a');
  const later = log.until((entry) => entry.startsWith('b'));
  log.push('c');
  log.push('b1');
  log.push('b2');
  expect(await later).toBe('b1');
  expect(log.entries).toEqual(['a', 'c', 'b1', 'b2']);
});

test('recordFrames logs the frames of every socket the page opens', async ({ page }) => {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  let sockets = 0;
  server.on('connection', (socket) => { sockets += 1; socket.send(`hello ${sockets}`); });
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const frames = recordFrames(page);
    const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await page.evaluate((target) => { new WebSocket(target); }, url);
    await frames.until((frame) => frame === 'hello 1');
    await page.evaluate((target) => { new WebSocket(target); }, url);
    await frames.until((frame) => frame === 'hello 2');
  } finally {
    for (const client of server.clients) client.terminate();
    await new Promise((resolve) => server.close(resolve));
  }
});
