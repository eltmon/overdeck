/**
 * PAN-6050 WI-18 (P14 D-13): desktop main's wiring of the preview tunnel in remote mode. The
 * dashboard's toolbar menu asks for **Open on this computer** (`PREVIEW_TUNNEL_IPC.OPEN`); main
 * starts the SOCKS listener once, routes the remote machine's memory-only tunnel partition
 * through it once per session, and opens a local preview window (local-preview-window.ts).
 * Kept out of main.ts so main stays a composition root.
 */
import { BaseWindow, session as electronSession, WebContentsView, type BaseWindow as BaseWindowType } from "electron";

import { isLoopbackPageUrl, listenSocks, probeDoor, routeSession, tunnelPartitionName, type RoutedSession, type TunnelRemote } from "./loopback-tunnel.js";
import { openLocalPreview, STRIP_HEIGHT, type PreviewContents, type PreviewViews } from "./local-preview-window.js";
import { PREVIEW_TUNNEL_IPC } from "./native-ipc-channels.js";
import { createPortForwards, PortForwardError } from "./port-forwards.js";
import { isOwnConnection } from "./socket-owner.js";

export interface PreviewTunnelRemote extends TunnelRemote {
  /** The remote dashboard's partition, `remote-<environmentId>` (connection.ts). */
  readonly partition: string;
}

export interface PreviewTunnelMainDeps {
  readonly onTrusted: (channel: string, listener: (event: unknown, ...args: unknown[]) => void) => void;
  readonly handleTrusted: (channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => void;
  /** Sends to the dashboard window (forwards changed). */
  readonly sendToDashboard: (channel: string, payload: unknown) => void;
  /** The remote dashboard, or null in local mode (the menu item never shows there). */
  readonly remote: () => PreviewTunnelRemote | null;
  /** Sends a page back to its streamed tab and raises the dashboard window. */
  readonly openInOverdeck: (tabId: string, url: string) => void;
}

const environmentIdOf = (remote: PreviewTunnelRemote) => remote.partition.replace(/^remote-/, "");

function createPreviewViews(partition: string, title: string): PreviewViews {
  const window: BaseWindowType = new BaseWindow({ width: 1280, height: 860, title });
  const preferences = { contextIsolation: true, sandbox: true, nodeIntegration: false } as const;
  const strip = new WebContentsView({ webPreferences: preferences });
  const guest = new WebContentsView({ webPreferences: { ...preferences, partition } });
  window.contentView.addChildView(strip);
  window.contentView.addChildView(guest);
  const layout = () => {
    const { width, height } = window.getContentBounds();
    strip.setBounds({ x: 0, y: 0, width, height: STRIP_HEIGHT });
    guest.setBounds({ x: 0, y: STRIP_HEIGHT, width, height: Math.max(0, height - STRIP_HEIGHT) });
  };
  layout();
  window.on("resize", layout);
  // The strip never leaves its own page; the guest opens new windows as navigations.
  strip.webContents.on("will-navigate", (event) => event.preventDefault());
  strip.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  guest.webContents.setWindowOpenHandler(({ url }) => {
    void guest.webContents.loadURL(url).catch(() => undefined);
    return { action: "deny" };
  });
  window.on("closed", () => {
    strip.webContents.close();
    guest.webContents.close();
  });
  return {
    strip: strip.webContents as unknown as PreviewContents,
    guest: guest.webContents as unknown as PreviewContents,
    close: () => window.close(),
    focus: () => window.focus(),
  };
}

export function installPreviewTunnel(deps: PreviewTunnelMainDeps): void {
  let listening: Promise<number> | null = null;
  const routed = new Set<string>();
  const ownConnection = (socket: Parameters<typeof isOwnConnection>[0]) => isOwnConnection(socket, { platform: process.platform, uid: process.getuid?.() });
  const socksPort = () => (listening ??= listenSocks({ remote: deps.remote, isOwnConnection: ownConnection }).then(({ port }) => port));

  // WI-19 (T3-39): forwarded ports, listed in Settings → Browser → Desktop app.
  const forwards = createPortForwards({
    remote: () => {
      const remote = deps.remote();
      return remote === null ? null : { ...remote, environmentId: environmentIdOf(remote) };
    },
    isOwnConnection: ownConnection,
  });
  forwards.subscribe((list) => deps.sendToDashboard(PREVIEW_TUNNEL_IPC.FORWARDS_CHANGED, list));
  deps.handleTrusted(PREVIEW_TUNNEL_IPC.LIST_FORWARDS, () => forwards.list());
  deps.handleTrusted(PREVIEW_TUNNEL_IPC.FORWARD, async (_event, port) => {
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, message: "Give a port from 1 to 65535." };
    try {
      return { ok: true, forward: await forwards.forward(port) };
    } catch (error) {
      return { ok: false, message: error instanceof PortForwardError || error instanceof Error ? error.message : String(error) };
    }
  });
  deps.onTrusted(PREVIEW_TUNNEL_IPC.STOP_FORWARD, (_event, id) => {
    if (typeof id === "string") forwards.stop(id);
  });

  deps.onTrusted(PREVIEW_TUNNEL_IPC.OPEN, (_event, tabId, url) => {
    const remote = deps.remote();
    if (remote === null || typeof tabId !== "string" || typeof url !== "string" || !isLoopbackPageUrl(url)) return;
    const partition = tunnelPartitionName(environmentIdOf(remote));
    void (async () => {
      if (!routed.has(partition)) {
        await routeSession(electronSession.fromPartition(partition) as unknown as RoutedSession, await socksPort());
        routed.add(partition);
      }
      await openLocalPreview(
        { tabId, url },
        {
          createViews: (title) => createPreviewViews(partition, title),
          probe: () => probeDoor(remote),
          openInOverdeck: deps.openInOverdeck,
        },
      );
    })().catch((error: unknown) => console.warn("[desktop/preview-tunnel] could not open the preview window:", error));
  });
}
