/**
 * `window.print()` on a server tab (PAN-6043, P7 of the browser epic PAN-6035, PRD D-12,
 * ORCA-22 blockedPrint, ORCA-36 adapted). Headless Chromium has no print dialog, so a page's
 * print silently did nothing. A page-world shim now routes `window.print` to a binding with a
 * random name per host process, hidden from the page the way the permission shim hides its own:
 *
 * - On an agent-led tab (an agent is assigned and no person controls it) the call is refused and
 *   counted; `blockedPrints(tab)` feeds the action effects, so the agent learns of it.
 * - On a tab nobody controls the call is ignored, as before, so an unattended page cannot fill
 *   the operator's Downloads.
 * - On a tab a person controls the host renders the page as a PDF and adds it to the tab's
 *   downloads shelf as `<title or host>.pdf`: at most one print per 10 s per tab, one in flight,
 *   and a PDF over 256 MiB (Orca `browser-print-viewers.ts`) is dropped with a warning.
 */
import { randomBytes } from 'node:crypto';

import type { BrowserHostInternals, ServerTab, TabChromeFeature } from './host-types.js';
import { saveBufferAsDownload } from './tab-downloads.js';

export const PRINT_COOLDOWN_MS = 10_000;
export const PRINT_MAX_BYTES = 256 * 1024 * 1024;

/** Per host process, so a page cannot guess the binding. */
export const PRINT_BINDING = `__overdeck_print_${randomBytes(6).toString('hex')}`;

/** The page-world script: keeps the binding to itself, removes it from the page's view, replaces print. */
export function printShimSource(binding: string): string {
  return `(() => {
  const binding = globalThis[${JSON.stringify(binding)}];
  if (typeof binding !== 'function') return;
  try { delete globalThis[${JSON.stringify(binding)}]; } catch {}
  Object.defineProperty(window, 'print', {
    configurable: true,
    writable: true,
    value: function print() { try { binding(''); } catch {} },
  });
})();`;
}

interface PrintState {
  blocked: number;
  /** `internals.now()` of the last print rendered, or null. */
  lastPrintAt: number | null;
  inFlight: boolean;
  readonly onBinding: (event: { readonly name: string }) => void;
}

const states = new WeakMap<ServerTab, PrintState>();

/** D-12: the `window.print()` calls refused on this tab while an agent led it. */
export const blockedPrints = (tab: ServerTab): number => states.get(tab)?.blocked ?? 0;

const fileNameFor = async (tab: ServerTab): Promise<string> => {
  const title = (await tab.page.title().catch(() => '')).trim();
  if (title !== '') return `${title}.pdf`;
  const host = URL.parse(tab.page.url())?.hostname ?? '';
  return `${host === '' ? 'page' : host}.pdf`;
};

async function render(tab: ServerTab, internals: BrowserHostInternals, state: PrintState): Promise<void> {
  state.inFlight = true;
  state.lastPrintAt = internals.now();
  try {
    const pdf = await tab.page.pdf({ printBackground: true });
    if (pdf.byteLength > PRINT_MAX_BYTES) {
      internals.warn(`[browser] printed page dropped: larger than ${PRINT_MAX_BYTES / 1024 / 1024} MiB`);
      return;
    }
    await saveBufferAsDownload(tab, internals, await fileNameFor(tab), pdf);
  } catch (error) {
    internals.warn('[browser] print failed:', error);
  } finally {
    state.inFlight = false;
  }
}

/** One `window.print()` call from the page. */
function onPrint(tab: ServerTab, internals: BrowserHostInternals, state: PrintState): void {
  if (tab.control.controller === null) {
    if (tab.control.agentId !== null) state.blocked += 1;
    return;
  }
  if (state.inFlight) return;
  if (state.lastPrintAt !== null && internals.now() - state.lastPrintAt < PRINT_COOLDOWN_MS) return;
  void render(tab, internals, state);
}

export const feature: TabChromeFeature = {
  install: async (tab, internals) => {
    const state: PrintState = {
      blocked: 0,
      lastPrintAt: null,
      inFlight: false,
      onBinding: (event) => {
        if (event.name === PRINT_BINDING) onPrint(tab, internals, state);
      },
    };
    states.set(tab, state);
    tab.cdp.on('Runtime.bindingCalled', state.onBinding);
    await tab.cdp.send('Runtime.enable');
    await tab.cdp.send('Page.enable');
    await tab.cdp.send('Runtime.addBinding', { name: PRINT_BINDING });
    await tab.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: printShimSource(PRINT_BINDING), runImmediately: true });
  },
  dispose: (tab) => {
    const state = states.get(tab);
    if (!state) return;
    tab.cdp.off('Runtime.bindingCalled', state.onBinding);
    states.delete(tab);
  },
};
