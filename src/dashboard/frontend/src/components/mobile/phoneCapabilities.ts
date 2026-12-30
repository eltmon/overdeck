/**
 * The phone capabilities seam (PAN-6051 D-13). The shared `/m` screens never import Capacitor;
 * the phone app (`apps/mobile/src/shell/phoneCapabilities.ts`) hands them the machine's label
 * and its native functions through `MobileApp`'s `capabilities` prop. The `/m` PWA passes none,
 * so every native-only action shows a message instead (D-12, NFR-3). The app reads
 * the current machine itself and passes it to its plugins; the shared code only gets a key that
 * tells one machine's history from another's (PAN-7945).
 */
import { createContext, useContext } from 'react';

/** The answer of Open on this device (T3-41). */
export type LocalPreviewResult =
  | { readonly kind: 'opened' }
  | { readonly kind: 'unsupported'; readonly reason: 'ios-version' | 'webview-features' }
  | { readonly kind: 'failed'; readonly message: string };

export interface PhoneCapabilities {
  /** The paired machine's name, as the phone shows it. */
  readonly machineLabel: string;
  /** Tells the machines apart in what the phone keeps for itself (`phoneHistory.ts`). No function takes it. */
  readonly machineKey: string;
  /** Opens a machine-loopback URL in the phone's native WebView (`http://localhost:<port>/…`). */
  readonly openLocalPreview?: (input: { readonly url: string }) => Promise<LocalPreviewResult>;
  /** Hands a file to the phone's share sheet. */
  readonly shareFile?: (input: { readonly name: string; readonly mime: string; readonly data: Blob }) => Promise<void>;
  /** Opens a URL in the phone's system browser. */
  readonly openExternal?: (url: string) => Promise<void>;
  /** Leaves this machine for the list of the phone's machines (PAN-7945). */
  readonly openMachines?: () => void;
  /** Opens the phone app's own settings screen (PAN-7826). */
  readonly openSettings?: () => void;
}

export const PhoneCapabilitiesContext = createContext<PhoneCapabilities | null>(null);

/** The phone app's capabilities, or null in the `/m` PWA. */
export function usePhoneCapabilities(): PhoneCapabilities | null {
  return useContext(PhoneCapabilitiesContext);
}

/** The machine's name: the app's label, else the page's host (the PWA). */
export function machineLabelOf(capabilities: PhoneCapabilities | null): string {
  return capabilities?.machineLabel ?? window.location.host;
}

/** Tells this machine from the phone's others; the PWA has one machine for each address. */
export function machineKeyOf(capabilities: PhoneCapabilities | null): string {
  return capabilities?.machineKey ?? window.location.host;
}

/** Opens a URL in the phone's system browser, or a new browser tab without the capability. */
export function openExternalUrl(capabilities: PhoneCapabilities | null, url: string): void {
  if (capabilities?.openExternal) {
    void capabilities.openExternal(url);
    return;
  }
  window.open(url, '_blank', 'noopener');
}
