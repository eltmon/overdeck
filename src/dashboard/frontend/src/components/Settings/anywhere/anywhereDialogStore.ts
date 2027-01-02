/**
 * Which Settings → Anywhere dialog is open from outside Settings (PAN-4869).
 * The command palette opens them; one host mounted in main.tsx renders the
 * dialog, so it outlives the palette.
 *
 * PAN-4942 W-LINK1 D-11: a machine-link card opens Link a machine with the
 * agent request it answers. `agentRequestId` holds it until close, and every
 * open without one sets it to null, so a later open from the palette never
 * resolves an old request.
 *
 * PAN-5801: `platform` holds the bot a `/settings?connect-bot=<id>` link asked
 * for, until close; every open without one sets it to null.
 *
 * PAN-8471: `peer` names the computer on the tailnet that Link a machine is for, in the same way.
 */
import { create } from 'zustand';

import type { BotPlatform } from './botSnippets';

export type AnywhereDialog =
  | 'link-machine'
  | 'add-fly-machine'
  | 'add-ssh-machine'
  | 'set-up-phone'
  | 'pair-device'
  | 'tailscale-setup'
  | 'connect-bot';

/** A computer that runs Overdeck: its name, and the address of its dashboard. */
export interface LinkPeer {
  label: string;
  url: string;
}

export interface AnywhereDialogOptions {
  /** PAN-4942: the agent request a Link a machine dialog resolves after it links. */
  agentRequestId?: string;
  /** PAN-5801: the bot Connect a bot opens with (from `/settings?connect-bot=<id>`). */
  platform?: BotPlatform;
  /** PAN-8471: the computer Link a machine is for. */
  peer?: LinkPeer;
}

interface AnywhereDialogState {
  dialog: AnywhereDialog | null;
  agentRequestId: string | null;
  platform: BotPlatform | null;
  peer: LinkPeer | null;
  openDialog: (dialog: AnywhereDialog, opts?: AnywhereDialogOptions) => void;
  close: () => void;
}

export const useAnywhereDialogStore = create<AnywhereDialogState>((set) => ({
  dialog: null,
  agentRequestId: null,
  platform: null,
  peer: null,
  openDialog: (dialog, opts) =>
    set({ dialog, agentRequestId: opts?.agentRequestId ?? null, platform: opts?.platform ?? null, peer: opts?.peer ?? null }),
  close: () => set({ dialog: null, agentRequestId: null, platform: null, peer: null }),
}));

export function openAnywhereDialog(dialog: AnywhereDialog, opts?: AnywhereDialogOptions): void {
  useAnywhereDialogStore.getState().openDialog(dialog, opts);
}
