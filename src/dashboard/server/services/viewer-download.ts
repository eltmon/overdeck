/**
 * When Overdeck downloads its browser by itself (PAN-8319). In the first hour it must not take the connection
 * from the parts that the first answer needs, so while the view is simple it waits for the first start of a
 * conversation from that view. That start begins the download on every system, not only in the desktop app.
 * The dashboard's own `pan sync` leaves the browser out for as long (`sync-auto-service.ts`).
 * In all other cases the desktop app's server downloads at boot, as before. Both ways go through `startAtBoot`,
 * which keeps the rules for root, `OVERDECK_PUBLIC_LINK_ONLY` and connections that cost money.
 */
import { ENGINE_SYNC_WAITS } from '../../../lib/browser/engine-install-step.js';
import { automaticInstallAllowed, sharedEngineInstaller, type BrowserEngineInstaller } from '../../../lib/browser/engine-installer.js';
import { beganInSimpleView, readHomeViewState, simpleViewHasStarted } from '../../../lib/overdeck/home-view.js';

type Installer = Pick<BrowserEngineInstaller, 'startAtBoot'>;

let asked = false;

/** True while the parts of the first answer go first. */
export async function viewerDownloadWaits(): Promise<boolean> {
  const { view, answered } = await readHomeViewState();
  return view === 'simple' && !answered && !simpleViewHasStarted();
}

/** What the dashboard's own `pan sync` gets, so that it leaves the browser out while the download waits. */
export async function viewerSyncEnv(): Promise<Record<string, string>> {
  const waits = await viewerDownloadWaits().catch(() => false);
  return waits ? { [ENGINE_SYNC_WAITS]: '1' } : {};
}

/** The desktop app's server at boot. */
export async function downloadViewerAtDesktopBoot(installer: Installer = sharedEngineInstaller()): Promise<void> {
  if (await viewerDownloadWaits()) return;
  asked = true;
  await installer.startAtBoot();
}

/** A conversation has started. One from the simple view begins the download, unless the browser is there or it runs already. */
export function downloadViewerAfterStart(name: string, installer: Installer = sharedEngineInstaller()): void {
  try {
    if (!beganInSimpleView(name)) return;
    asked = true;
    void installer.startAtBoot();
  } catch (error) {
    // The start itself went well; the viewer is not worth an error there.
    console.warn('[viewer-download] not started:', error);
  }
}

/** Whether a missing browser comes by itself: this server has asked for it, and it may download. */
export const viewerDownloadComes = (): boolean => asked && automaticInstallAllowed();

export function _resetViewerDownloadForTests(): void {
  asked = false;
}
