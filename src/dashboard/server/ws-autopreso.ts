import http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { autoPresoSession } from '../../autopreso/session.js';
import { boundedAutoPresoElements } from '../../autopreso/limits.js';
import { atPath, onUpgrade } from './upgrade-dispatcher.js';
import { authorizeDashboardUpgrade, channelOfIncoming, rejectUpgrade, trackDeviceSocket } from './ws-auth.js';

function sendJson(ws: WebSocket, payload: unknown): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function boundedSnapshotPayload(type: 'whiteboard:snapshot' | 'whiteboard:update') {
  const snapshot = autoPresoSession.snapshot();
  return { type, ...snapshot, elements: boundedAutoPresoElements(snapshot.elements) };
}

export function setupAutoPresoWebSocket(server: http.Server): void {
  const wss = new WebSocketServer({ noServer: true });

  onUpgrade(server, {
    name: 'setupAutoPresoWebSocket',
    takes: atPath('/ws/autopreso'),
    handle: (request, socket, head) => {
      const auth = authorizeDashboardUpgrade(request.headers, request.method ?? 'GET', 'admin', channelOfIncoming(request));
      if (!auth.ok) {
        rejectUpgrade(socket, auth.status, auth.message);
        return;
      }
      wss.handleUpgrade(request, socket, head, (ws) => {
        trackDeviceSocket(auth.credential, ws);
        wss.emit('connection', ws, request);
      });
    },
  });

  wss.on('connection', (ws: WebSocket) => {
    sendJson(ws, boundedSnapshotPayload('whiteboard:snapshot'));
    const unsubscribe = autoPresoSession.subscribe(() => {
      sendJson(ws, boundedSnapshotPayload('whiteboard:update'));
    });
    ws.on('close', unsubscribe);
    ws.on('error', unsubscribe);
  });
}
