/**
 * The rules and messages of "Open on this device" (PAN-6051 D-11, D-12, NFR-3) in one place, so
 * the More menu, the new-tab sheet and the link sheet say the same thing. Every unsupported case
 * shows a message; none is a silent no-op.
 */
import { settingsPathText, type BrowserExecutionHost } from '@overdeck/contracts';

import type { LocalPreviewResult, PhoneCapabilities } from '../phoneCapabilities';
import { parseUrl } from '../../../lib/parseUrl';
import { isLoopbackUrl } from './loopbackUrl';

export type OpenOnDeviceDecision = { readonly kind: 'open' } | { readonly kind: 'message'; readonly text: string };

export interface OpenOnDeviceContext {
  readonly capabilities: PhoneCapabilities | null;
  readonly machineLabel: string;
}

/** Whether the URL (and the tab it comes from) can open on this device, before asking the phone. */
export function openOnDevice(
  target: { readonly url: string; readonly executionHost?: BrowserExecutionHost },
  context: OpenOnDeviceContext,
): OpenOnDeviceDecision {
  if (target.executionHost?.kind === 'linked') {
    return { kind: 'message', text: `This tab browses ${target.executionHost.label}'s network. Open it from that machine's phone link.` };
  }
  if (!isLoopbackUrl(target.url)) {
    return { kind: 'message', text: `Open on this device opens only dev servers on ${context.machineLabel}'s localhost.` };
  }
  // The tunnel always dials `localhost`, so a host-routed name like `app.localhost` would reach the wrong site.
  const host = parseUrl(target.url)?.hostname.toLowerCase() ?? '';
  if (host.endsWith('.localhost')) {
    return { kind: 'message', text: `Open on this device opens localhost:<port> addresses only, not ${host}. Use Open in Overdeck browser.` };
  }
  if (!context.capabilities?.openLocalPreview) return { kind: 'message', text: 'Open on this device needs the Overdeck app.' };
  return { kind: 'open' };
}

/** The message for what the phone answered, or null when the preview opened. */
export function localPreviewMessage(result: LocalPreviewResult): string | null {
  if (result.kind === 'opened') return null;
  if (result.kind === 'failed') return result.message;
  return result.reason === 'ios-version' ? 'Open on this device needs iOS 17 or later.' : 'Update Android System WebView to open dev servers on this device.';
}

/** The machine's switch is off (Settings → Browser → Network → phone_tunnel). */
export const phoneTunnelOffMessage = (machineLabel: string) =>
  `Open on this device is turned off in ${settingsPathText('browser-network')} on ${machineLabel}.`;

/**
 * Checks, then opens: the machine's switch (read from `GET /api/browser/settings`, which a phone
 * may read), then the phone. Resolves to a message to show, or null when the preview opened; it
 * never rejects.
 */
export async function runOpenOnDevice(
  target: { readonly url: string; readonly executionHost?: BrowserExecutionHost },
  context: OpenOnDeviceContext,
  readPhoneTunnel: () => Promise<boolean | null> = readPhoneTunnelSetting,
): Promise<string | null> {
  try {
    const decision = openOnDevice(target, context);
    if (decision.kind === 'message') return decision.text;
    if ((await readPhoneTunnel()) === false) return phoneTunnelOffMessage(context.machineLabel);
    return localPreviewMessage(await context.capabilities!.openLocalPreview!({ url: target.url }));
  } catch (error) {
    // NFR-3: every failure ends in a message, never a silent rejection.
    return `Open on this device failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}

async function readPhoneTunnelSetting(): Promise<boolean | null> {
  const response = await fetch('/api/browser/settings', { credentials: 'include' }).catch(() => null);
  if (!response?.ok) return null;
  const body = (await response.json().catch(() => null)) as { network?: { phoneTunnel?: unknown } } | null;
  return typeof body?.network?.phoneTunnel === 'boolean' ? body.network.phoneTunnel : null;
}
