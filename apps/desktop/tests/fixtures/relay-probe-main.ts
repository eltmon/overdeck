/**
 * PAN-6050 WI-7 (checkpoint CP-14.1): an Electron main used only by
 * `relay-handshake.slow.test.ts`. It needs only the WI-2 relay: it opens a window
 * with one `<webview>` on the test's fixture page, attaches the guest's bare
 * `webContents.debugger` to `createCdpRelayConnection`, and serves the relay on a
 * loopback WebSocket that accepts one connection. It prints
 * `RELAY_ENDPOINT ws://127.0.0.1:<port>/<secret>` once the guest is attached.
 *
 * Inputs (environment): RELAY_PROBE_URL, the page the guest loads first;
 * RELAY_PROBE_USER_DATA, a fresh user-data directory.
 */
import { randomBytes } from "node:crypto";

import { app, BrowserWindow, type WebContents } from "electron";
import { WebSocketServer, type WebSocket } from "ws";

import { createCdpRelayConnection, type CdpRelayConnection } from "../../src/browser/cdp-relay.js";

const pageUrl = process.env["RELAY_PROBE_URL"];
const userData = process.env["RELAY_PROBE_USER_DATA"];
if (!pageUrl || !userData) {
  console.error("relay-probe: RELAY_PROBE_URL and RELAY_PROBE_USER_DATA are required");
  process.exit(2);
}
app.setPath("userData", userData);

const fail = (message: string): never => {
  console.error(`relay-probe: ${message}`);
  app.exit(1);
  throw new Error(message);
};

async function serveRelay(guest: WebContents): Promise<string> {
  const debuggee = guest.debugger;
  debuggee.attach("1.3");
  let relay: CdpRelayConnection | null = null;
  debuggee.on("message", (_event, method, params, sessionId) => relay?.event(method, params, sessionId));
  const secret = randomBytes(24).toString("base64url");
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, path: `/${secret}` });
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  let taken = false;
  server.on("connection", (socket: WebSocket) => {
    if (taken) {
      socket.close(1008, "one connection only");
      return;
    }
    taken = true;
    relay = createCdpRelayConnection(
      {
        send: (method, params, sessionId) => debuggee.sendCommand(method, params, sessionId),
        receivesScreencast: () => true,
        ackScreencastFrame: (frameId) =>
          void debuggee.sendCommand("Page.screencastFrameAck", { sessionId: frameId }).catch(() => {}),
        targetId: () =>
          debuggee
            .sendCommand("Target.getTargetInfo")
            .then((result: { targetInfo: { targetId: string } }) => result.targetInfo.targetId),
        url: () => guest.getURL(),
        title: () => guest.getTitle(),
        userAgent: () => guest.getUserAgent(),
        setDownloadDirectory: () => {},
        permissions: () => {},
      },
      (message) => socket.send(message),
      () => socket.close(),
    );
    socket.on("message", (data) => relay?.receive(data.toString()));
    socket.on("close", () => {
      relay = null;
    });
  });
  const { port } = server.address() as { port: number };
  return `ws://127.0.0.1:${port}/${secret}`;
}

void app.whenReady().then(() => {
  const window = new BrowserWindow({
    width: 1280,
    height: 800,
    show: true,
    webPreferences: { webviewTag: true, contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  window.webContents.once("did-attach-webview", (_event, guest) => {
    const announce = () =>
      void serveRelay(guest).then(
        (endpoint) => console.log(`RELAY_ENDPOINT ${endpoint}`),
        (cause: unknown) => fail(cause instanceof Error ? cause.message : String(cause)),
      );
    if (guest.isLoadingMainFrame()) guest.once("did-stop-loading", announce);
    else announce();
  });
  const html = `<!doctype html><body style="margin:0"><webview src="${pageUrl}" partition="persist:relay-probe" style="position:fixed;inset:0;width:1280px;height:800px"></webview></body>`;
  void window.loadURL(`data:text/html,${encodeURIComponent(html)}`);
});

app.on("window-all-closed", () => app.quit());
