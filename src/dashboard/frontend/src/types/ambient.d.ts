/**
 * Ambient type declarations for packages installed in the devcontainer
 * but not available during local type-checking.
 *
 * These packages are listed in package.json and are installed via the
 * devcontainer postCreateCommand. TypeScript sees them at build time
 * (inside Docker); these stubs prevent TS2307 errors in non-Docker envs.
 */

// ─── Overdeck Desktop Bridge ────────────────────────────────────────────────
// Injected by apps/desktop/src/preload.ts via contextBridge.exposeInMainWorld.
// Only present when running inside the Electron desktop app.

interface OverdeckBridgeDesktopSettings {
  tray: { showBadge: boolean; tooltipDetail: 'minimal' | 'full' };
  notifications: {
    inputNeeded: boolean;
    stuckAgents: boolean;
    mergeFailures: boolean;
    workComplete: boolean;
    planningDone: boolean;
    mergeReady: boolean;
  };
  autoStart: { enabled: boolean; nagCount: number; nagDismissed: boolean };
}

/** PAN-6050 WI-19: a forwarded port (`id` is `<environmentId>:<remotePort>`). */
interface DesktopPortForward {
  readonly id: string;
  readonly environmentId: string;
  readonly remotePort: number;
  readonly localPort: number;
}

interface OverdeckBridge {
  isDesktopApp(): boolean;
  getServerUrl(): string | null;
  getWsUrl(): string | null;
  pickFolder(): Promise<string | null>;
  openExternal(url: string): Promise<void>;
  openTerminalWindow(sessionName: string, title: string): void;
  setAlwaysOnTop(value: boolean): void;
  onMenuAction(listener: (action: string) => void): () => void;
  /** PAN-6050 D-17: links macOS opens with Overdeck as the default browser (older builds lack it). */
  onWebLinkOpen?(listener: (url: string) => void): () => void;
  /** PAN-6050 D-13: Open on this computer; `available` only on a remote machine's dashboard. */
  readonly previewTunnel?: {
    readonly available: boolean;
    open(tabId: string, url: string): void;
    /** WI-19: the remote machine's ports forwarded to this computer. */
    listForwards?(): Promise<DesktopPortForward[]>;
    forward?(port: number): Promise<{ readonly ok: true; readonly forward: DesktopPortForward } | { readonly ok: false; readonly message: string }>;
    stopForward?(id: string): void;
    onForwardsChanged?(listener: (forwards: DesktopPortForward[]) => void): () => void;
  };
  getDesktopSettings(): Promise<OverdeckBridgeDesktopSettings>;
  updateDesktopSetting(key: string, value: unknown): Promise<void>;
  notify(
    eventType: keyof OverdeckBridgeDesktopSettings['notifications'],
    title: string,
    body: string,
  ): Promise<void>;
  restartDashboard(): Promise<void>;
  getUpdateStatus(): Promise<import('@overdeck/contracts').UpdateSnapshot>;
  checkForUpdates(): Promise<import('@overdeck/contracts').UpdateSnapshot>;
  downloadUpdate(): Promise<import('@overdeck/contracts').UpdateSnapshot>;
  quitAndInstall(): void;
  onUpdateStatus(listener: (status: import('@overdeck/contracts').UpdateSnapshot) => void): () => void;
  /** Show and focus this window (PAN-5349); older desktop builds lack it. */
  raiseWindow?(): void;
  /** PAN-6050: the webview host layer of native browser tabs; older desktop builds lack it. */
  browser?: OverdeckDesktopBrowserBridge;
}

/** PAN-6050 WI-9: one native tab the desktop asks the host layer to mount. */
interface OverdeckDesktopBrowserTab {
  readonly tabId: string;
  readonly url: string;
  /** The partition name desktop main minted; it refuses any other. */
  readonly partition: string;
  readonly zoomFactor: number;
  readonly colorScheme: 'system' | 'light' | 'dark';
  readonly audioMuted: boolean;
}

interface OverdeckDesktopBrowserBridge {
  onCreateTab(listener: (tab: OverdeckDesktopBrowserTab) => void): () => void;
  onCloseTab(listener: (tabId: string) => void): () => void;
  onPointer(listener: (pointer: { tabId: string; phase: 'move' | 'click'; x: number; y: number }) => void): () => void;
  onViewerSize(listener: (change: { tabId: string; size: { width: number; height: number } | null }) => void): () => void;
  onPainting(listener: (change: { tabId: string; active: boolean }) => void): () => void;
  reportHostReady(ready: boolean): void;
  registerGuest(tabId: string, webContentsId: number): void;
  reportShown(tabId: string, shown: boolean): void;
  /** PAN-6050 WI-15: a right-click in a guest, with its misspelled word and suggestions. */
  onContextMenu?(listener: (spelling: { tabId: string; misspelledWord: string; suggestions: string[] }) => void): () => void;
  /** PAN-6050 WI-15: replaces the misspelled word, or adds it to the dictionary. */
  chooseSpelling?(tabId: string, action: 'replace' | 'addToDictionary', word: string): void;
  /** PAN-6050 WI-16: a native tab's picture-in-picture window; older desktop builds lack it. */
  openPictureInPicture?(tabId: string): void;
  closePictureInPicture?(tabId: string): void;
  /** PAN-6050 WI-14: the shortcuts a focused guest forwards; older desktop builds lack it. */
  setForwardedShortcuts?(shortcuts: ReadonlyArray<import('../components/Stage/panes/browser/useBrowserShortcuts').ForwardedBrowserShortcut>): void;
}

interface Window {
  overdeckBridge?: OverdeckBridge;
  __orbs?: readonly import('../components/GodView/confluence/useConfluenceData').ConfluenceOrb[];
}

declare module 'framer-motion' {
  import * as React from 'react';

  export type Variants = Record<string, Record<string, unknown>>;
  export type Transition = Record<string, unknown>;
  export type HTMLMotionProps<T extends keyof React.JSX.IntrinsicElements> =
    React.ComponentProps<T> & {
      initial?: Record<string, unknown> | string;
      animate?: Record<string, unknown> | string;
      exit?: Record<string, unknown> | string;
      transition?: Transition;
      variants?: Variants;
      layout?: boolean | string;
      layoutId?: string;
      whileHover?: Record<string, unknown>;
      whileTap?: Record<string, unknown>;
    };

  type MotionComponent = {
    [K in keyof React.JSX.IntrinsicElements]: React.ComponentType<
      HTMLMotionProps<K>
    >;
  };

  export const motion: MotionComponent;
  export const AnimatePresence: React.FC<{
    children?: React.ReactNode;
    mode?: 'sync' | 'wait' | 'popLayout';
    initial?: boolean;
    onExitComplete?: () => void;
  }>;
}

declare module '@visx/group' {
  import * as React from 'react';
  export interface GroupProps {
    top?: number;
    left?: number;
    children?: React.ReactNode;
    [key: string]: unknown;
  }
  export const Group: React.FC<GroupProps>;
}

declare module '@visx/shape' {
  import * as React from 'react';
  export interface ArcProps {
    innerRadius?: number;
    outerRadius?: number;
    startAngle?: number;
    endAngle?: number;
    [key: string]: unknown;
  }
  export function Arc(props: ArcProps & { children?: (props: { path: unknown }) => React.ReactNode }): React.ReactElement;
  export function Pie(props: Record<string, unknown> & { children?: (props: unknown) => React.ReactNode }): React.ReactElement;
}

declare module '@visx/scale' {
  export function scaleOrdinal<Domain, Range>(config: {
    domain?: Domain[];
    range?: Range[];
  }): (value: Domain) => Range;
}
