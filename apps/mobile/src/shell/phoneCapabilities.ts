/**
 * The phone app's capabilities for the shared `/m` screens (PAN-6051 D-13): the machine's label
 * and the native functions `MobileApp` cannot reach itself.
 *
 * - `openLocalPreview` (Open on this device, D-12): starts the byte pump once, rewrites the
 *   loopback URL to the stand-in host `ovdk.test` and opens the native screen in the current
 *   machine's own data store. The environment id is read here, not taken from the shared code.
 * - `shareFile` (D-14): writes the file to the app's cache with `@capacitor/filesystem` and hands
 *   it to the share sheet with `@capacitor/share`.
 * - `openExternal`: the system browser, through `@capacitor/browser`.
 * - `openSettings` (PAN-7826): the app's settings screen, which is outside the machine view.
 */
import { Browser } from '@capacitor/browser';
import { Directory, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';

import type { PhoneCapabilities, LocalPreviewResult } from '../../../../src/dashboard/frontend/src/components/mobile/phoneCapabilities';
import { parseUrl } from '../../../../src/dashboard/frontend/src/lib/parseUrl';
import { LOCAL_PREVIEW_HOST, OverdeckLocalPreview } from '../native/localPreview';
import { encodeBase64, startLocalPreviewPump } from './localPreviewTunnel';
import { currentMachine } from './session';

let pump: Promise<() => Promise<void>> | null = null;

/** The pump runs once per app session; the plugin's events reach it for every preview. */
function ensurePump(): Promise<() => Promise<void>> {
  pump ??= startLocalPreviewPump({ plugin: OverdeckLocalPreview }).catch((error: unknown) => {
    pump = null;
    throw error;
  });
  return pump;
}

/** `http://localhost:5173/a` → `http://ovdk.test:5173/a`; any loopback host maps to the stand-in. */
export function standInUrl(value: string): string | null {
  const url = parseUrl(value);
  if (!url || url.protocol !== 'http:') return null;
  url.hostname = LOCAL_PREVIEW_HOST;
  return url.href;
}

async function openLocalPreview({ url }: { url: string }): Promise<LocalPreviewResult> {
  try {
    const machine = currentMachine();
    if (!machine) return { kind: 'failed', message: 'No machine is selected.' };
    const target = standInUrl(url);
    if (target === null) return { kind: 'failed', message: 'Open on this device opens http:// dev servers on localhost.' };
    const support = await OverdeckLocalPreview.support();
    if (!support.supported) return { kind: 'unsupported', reason: support.reason ?? 'webview-features' };
    await ensurePump();
    await OverdeckLocalPreview.open({ environmentId: machine.environmentId, url: target });
    return { kind: 'opened' };
  } catch (error) {
    return { kind: 'failed', message: error instanceof Error ? error.message : String(error) };
  }
}

async function shareFile({ name, data }: { name: string; mime: string; data: Blob }): Promise<void> {
  const safeName = name.replace(/[/\\]/g, '_') || 'download';
  const written = await Filesystem.writeFile({
    path: `shared/${safeName}`,
    data: encodeBase64(new Uint8Array(await data.arrayBuffer())),
    directory: Directory.Cache,
    recursive: true,
  });
  await Share.share({ files: [written.uri] });
}

export function createPhoneCapabilities(machineLabel: string, machineKey: string, { openSettings, openMachines }: { openSettings: () => void; openMachines: () => void }): PhoneCapabilities {
  return {
    machineLabel,
    machineKey,
    openMachines,
    openLocalPreview,
    shareFile,
    openExternal: (url) => Browser.open({ url }),
    openSettings,
  };
}
