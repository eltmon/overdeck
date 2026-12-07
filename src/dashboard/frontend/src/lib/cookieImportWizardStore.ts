/**
 * Whether the cookie-import wizard is open, and what opened it (PAN-6045, PRD §5.14, D-14).
 *
 * Every entry point (Settings, the command palette, the new-tab hint, the New profile dialog and
 * P8b's profile chip menu) calls `useCookieImportWizard.getState().open({ targetProfileId?, opener? })`.
 * One host, mounted in App.tsx, renders the wizard over whatever page is showing. `targetProfileId`
 * preselects the Existing profile; `opener` is the browser pane that asked, so "Open a tab with this
 * profile" opens beside it.
 */
import type { BrowserTabOwner } from '@overdeck/contracts';
import { create } from 'zustand';

export interface CookieImportWizardOpenInput {
  readonly targetProfileId?: string;
  readonly opener?: { readonly owner: BrowserTabOwner };
}

interface CookieImportWizardState {
  isOpen: boolean;
  targetProfileId: string | null;
  opener: { readonly owner: BrowserTabOwner } | null;
  open: (input?: CookieImportWizardOpenInput) => void;
  close: () => void;
}

export const useCookieImportWizard = create<CookieImportWizardState>((set) => ({
  isOpen: false,
  targetProfileId: null,
  opener: null,
  open: (input = {}) => set({ isOpen: true, targetProfileId: input.targetProfileId ?? null, opener: input.opener ?? null }),
  close: () => set({ isOpen: false, targetProfileId: null, opener: null }),
}));
