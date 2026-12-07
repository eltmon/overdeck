// PAN-6046 (PRD WI-8, D-6): the saved-password detector's entry. The host installs this bundle
// (src/lib/browser/design/password-detector.generated.ts) with
// `Page.addScriptToEvaluateOnNewDocument({ worldName: 'overdeck-passwords', runImmediately: true })`,
// so it runs in an isolated world of every document; page script cannot see its globals.
//
// Out: reports go through the world-scoped CDP binding `__overdeckPasswordsReport` as JSON
// `{ kind, payload }` (kinds: Orca's guest channel names). The host adds the binding with
// `executionContextName: 'overdeck-passwords'`, so page script can neither see nor call it, and it
// takes each report's origin from the main frame, never from the payload.
// In: the host calls `globalThis.__overdeckPasswords.enable(options)` once the document is ready
// and `.fill(request)` to apply a fill it was handed. Nothing observes the page before `enable`.
// In a subframe nothing is installed (top frame only, as in Orca).
import { installBrowserPasswordDetector } from './detector';
import type { BrowserPasswordGuestPort } from './guest-port';

export const PASSWORDS_REPORT_BINDING = '__overdeckPasswordsReport';
export const PASSWORDS_GLOBAL = '__overdeckPasswords';

const scope = globalThis as Record<string, unknown>;

const port: BrowserPasswordGuestPort = {
  send: (kind, payload) => {
    const binding = scope[PASSWORDS_REPORT_BINDING];
    if (typeof binding === 'function') (binding as (message: string) => void)(JSON.stringify({ kind, payload }));
  },
};

// Install once per world: a re-evaluated bundle keeps the running detector.
if (scope[PASSWORDS_GLOBAL] === undefined) {
  const control = installBrowserPasswordDetector(port);
  if (control) scope[PASSWORDS_GLOBAL] = control;
}
