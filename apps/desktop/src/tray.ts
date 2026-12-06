/**
 * System tray for the Overdeck desktop app.
 *
 * Creates a Tray with:
 * - Color-coded icon: green (idle), yellow (working), red (attention needed)
 * - Agent count badge overlay (macOS dock badge)
 * - Rich tooltip: agent count, attention items, last activity
 * - Context menu: Show Dashboard, Start/Stop Cloister, Emergency Stop, Settings, Quit
 *
 * Polls /api/health every 5s for live status, and (PAN-6058) the tightest
 * plan-usage limit from /api/plan-usage/tightest once a minute: one line at
 * the end of the tooltip and at the top of the menu, and on macOS the
 * menu-bar title at 80 % or more. That route is passive, so the tray never
 * keeps the plan-usage poller awake.
 */

import * as Path from "node:path";

import { app, Menu, nativeImage, Tray } from "electron";
import type { MenuItemConstructorOptions } from "electron";

import {
  callServerApi,
  showOrCreateWindow,
  dispatchMenuAction,
  isQuitting,
  openConnectWindowFromMenu,
  useThisComputer,
} from "./main.js";
import { resolveResourcePath } from "./main.js";
import { getDesktopSettings } from "./settings.js";
import { dashboardFetch, getActiveDashboard } from "./connection.js";
import { formatTrayUsage, trayTitle, type TrayTightest } from "./tray-usage.js";

export type AgentStatus = "idle" | "working" | "attention";

let tray: Tray | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;
/** Health ticks since start; the plan-usage line refreshes every 12th (60 s). */
let healthTicks = 0;
/** The tightest plan-usage limit as one line; null before the first reading or with none. */
let usageLine: string | null = null;
const USAGE_EVERY_TICKS = 12;

// ─── Icon ─────────────────────────────────────────────────────────────────────

const STATUS_COLORS: Record<AgentStatus, string> = {
  idle: "#22c55e",
  working: "#f59e0b",
  attention: "#ef4444",
};

function createTrayIcon(status: AgentStatus): Electron.NativeImage {
  const color = STATUS_COLORS[status];
  // 16×16 circle SVG rendered to NativeImage buffer
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16">
    <circle cx="8" cy="8" r="7" fill="${color}" stroke="#00000033" stroke-width="0.5"/>
    <ellipse cx="8" cy="8" rx="5.5" ry="3.8" stroke="#ffffff44" stroke-width="0.5" fill="none"/>
    <circle cx="8" cy="8" r="2" fill="#ffffff99"/>
    <circle cx="8" cy="8" r="1" fill="#00000066"/>
  </svg>`;

  return nativeImage.createFromBuffer(Buffer.from(svg));
}

// ─── Tooltip ──────────────────────────────────────────────────────────────────

function buildTooltip(agentCount: number, attentionCount: number, lastActivity: string | null): string {
  const settings = getDesktopSettings();
  const active = getActiveDashboard();
  const title = active.kind === "remote" ? `Overdeck — ${active.label}` : "Overdeck";
  if (settings.tray.tooltipDetail === "minimal") {
    return `${title} — ${agentCount} agent${agentCount !== 1 ? "s" : ""}`;
  }

  const lines = [title];
  lines.push(`${agentCount} agent${agentCount !== 1 ? "s" : ""} running`);
  if (attentionCount > 0) {
    lines.push(`⚠ ${attentionCount} need${attentionCount !== 1 ? "" : "s"} attention`);
  }
  if (lastActivity) {
    lines.push(`Last: ${lastActivity}`);
  }
  if (usageLine) lines.push(usageLine);
  return lines.join("\n");
}

// ─── Context menu ─────────────────────────────────────────────────────────────

function buildContextMenu(): Electron.Menu {
  const usage: MenuItemConstructorOptions[] = usageLine ? [{ label: usageLine, enabled: false }, { type: "separator" }] : [];
  const template: MenuItemConstructorOptions[] = [
    ...usage,
    {
      label: "Show Dashboard",
      click: () => showOrCreateWindow(),
    },
    {
      label: "Connect to a Machine…",
      click: () => openConnectWindowFromMenu(),
    },
    {
      label: "Use This Computer",
      enabled: getActiveDashboard().kind === "remote",
      click: () => useThisComputer(),
    },
    { type: "separator" },
    {
      label: "Start Cloister",
      click: () => callServerApi("/api/cloister/start", "POST"),
    },
    {
      label: "Stop Cloister",
      click: () => callServerApi("/api/cloister/stop", "POST"),
    },
    {
      label: "Emergency Stop All",
      click: () => callServerApi("/api/agents/emergency-stop", "POST"),
    },
    { type: "separator" },
    {
      label: "Settings",
      click: () => {
        showOrCreateWindow();
        dispatchMenuAction("open-settings");
      },
    },
    { type: "separator" },
    {
      label: "Quit",
      click: () => {
        // isQuitting is set by app.on("before-quit")
        app.quit();
      },
    },
  ];
  return Menu.buildFromTemplate(template);
}

// ─── Polling ──────────────────────────────────────────────────────────────────

interface HealthResponse {
  agentCount?: number;
  attentionCount?: number;
  lastActivity?: string;
  status?: string;
}

async function refreshTrayStatus(): Promise<void> {
  if (!tray || isQuitting) return;
  if (!getActiveDashboard().baseUrl) return;

  try {
    const resp = await dashboardFetch("/api/health", { signal: AbortSignal.timeout(3_000) });
    if (!resp.ok) return;

    const data = (await resp.json()) as HealthResponse;
    const agentCount = data.agentCount ?? 0;
    const attentionCount = data.attentionCount ?? 0;
    const lastActivity = data.lastActivity ?? null;

    const status: AgentStatus =
      attentionCount > 0 ? "attention" : agentCount > 0 ? "working" : "idle";

    tray.setImage(createTrayIcon(status));
    tray.setToolTip(buildTooltip(agentCount, attentionCount, lastActivity));
    tray.setContextMenu(buildContextMenu());

    // macOS dock badge
    const settings = getDesktopSettings();
    if (settings.tray.showBadge && process.platform === "darwin" && app.dock) {
      app.dock.setBadge(agentCount > 0 ? String(agentCount) : "");
    }
  } catch {
    // Server not ready yet — silently skip
  }
}

/** Read the tightest plan-usage limit; any failure keeps the last line. */
async function refreshTrayUsage(): Promise<void> {
  if (!tray || isQuitting) return;
  if (!getActiveDashboard().baseUrl) return;
  try {
    const resp = await dashboardFetch("/api/plan-usage/tightest", { signal: AbortSignal.timeout(3_000) });
    if (!resp.ok) return;
    const data = (await resp.json()) as { tightest?: TrayTightest | null };
    const tightest = data.tightest ?? null;
    usageLine = formatTrayUsage(tightest, Date.now());
    if (process.platform === "darwin") tray?.setTitle(trayTitle(tightest));
    tray?.setContextMenu(buildContextMenu());
  } catch {
    // Server not ready yet, or an older dashboard without the route: keep the last line.
  }
}

// ─── Public API ───────────────────────────────────────────────────────────────

export function createTray(): void {
  if (tray) return;

  const icon = createTrayIcon("idle");
  tray = new Tray(icon);
  tray.setToolTip("Overdeck");
  tray.setContextMenu(buildContextMenu());

  // Single-click opens dashboard on all platforms
  tray.on("click", () => showOrCreateWindow());

  // Start polling
  pollTimer = setInterval(() => {
    void refreshTrayStatus();
    healthTicks += 1;
    if (healthTicks % USAGE_EVERY_TICKS === 0) void refreshTrayUsage();
  }, 5_000);
  void refreshTrayStatus();
  void refreshTrayUsage();
}

/** Rebuild the context menu and tooltip after a switch between this computer and the chosen machine. */
export function refreshTrayMode(): void {
  if (!tray) return;
  const active = getActiveDashboard();
  tray.setToolTip(active.kind === "remote" ? `Overdeck — ${active.label}` : "Overdeck");
  // A different dashboard: its plan usage, not the last one's.
  usageLine = null;
  if (process.platform === "darwin") tray.setTitle("");
  tray.setContextMenu(buildContextMenu());
  void refreshTrayStatus();
  void refreshTrayUsage();
}

export function destroyTray(): void {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  healthTicks = 0;
  usageLine = null;
  tray?.destroy();
  tray = null;
}
