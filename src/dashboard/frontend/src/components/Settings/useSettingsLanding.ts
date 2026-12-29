import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { toast } from 'sonner';
import { isSettingsPlaceId, SETTINGS_PLACES, settingsPlaceChain, type SettingsPlace } from '@overdeck/contracts';

import { consumePendingSettingsSection, initialSettingsSection, subscribeSettingsSection } from '../../lib/settingsSection';
import { PROVIDER_ROW_ID_PREFIX, type ProviderFocusRequest } from './sections/ProviderManagementSection';

/** How long the page may take to load before a landing gives up. */
const PAGE_WAIT_MS = 30_000;
/** How long an id that is no place is looked for. */
const UNKNOWN_ID_WAIT_MS = 2000;
/** How long a control may appear after its section: Jira and Anywhere load late. */
export const CONTROL_WAIT_MS = 5000;
/** How long the landed element is marked; `settings-landed` in index.css has the same length. */
export const LANDED_MARK_MS = 2000;
const FIND_INTERVAL_MS = 50;
const ALIGN_INTERVAL_MS = 120;
const MAX_ALIGNMENTS = 60;

/** The person takes over with any of these; the landing then stops where they are. */
const TAKE_OVER_EVENTS = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;

/** The deepest place of the chain that is on the page. */
function shownPlace(chain: readonly Pick<SettingsPlace, 'id'>[]): { element: HTMLElement; depth: number } | null {
  for (let depth = chain.length - 1; depth >= 0; depth--) {
    const element = document.getElementById(chain[depth]!.id);
    if (element) return { element, depth };
  }
  return null;
}

function openDetailsAround(element: HTMLElement): void {
  for (let details = element.closest('details'); details; details = details.parentElement?.closest('details') ?? null) {
    details.open = true;
  }
}

/** Focus and mark the element. It is never clicked: a link shows a control, it does not use it. */
function markLanded(element: HTMLElement): void {
  // A provider row has focused its key field already.
  if (!element.contains(document.activeElement)) {
    if (element.tabIndex < 0) element.tabIndex = -1;
    element.focus({ preventScroll: true });
  }
  element.setAttribute('data-settings-landed', '');
  setTimeout(() => element.removeAttribute('data-settings-landed'), LANDED_MARK_MS);
}

/**
 * Bring a place into view, focus it and mark it. Returns the function that stops the landing.
 *
 * On a fresh navigation the place may not be mounted yet, and the sections above it load late and
 * move it for about 1.5 s after the first scroll (PAN-1600). So the page is aligned again and again
 * until that no longer moves the element. While a control is missing, its section is shown.
 */
function startLanding(id: string): () => void {
  const chain: readonly Pick<SettingsPlace, 'id' | 'label'>[] = isSettingsPlaceId(id) ? settingsPlaceChain(id) : [{ id, label: id }];
  const started = Date.now();
  const pageWait = isSettingsPlaceId(id) ? PAGE_WAIT_MS : UNKNOWN_ID_WAIT_MS;
  let shownSince: number | null = null;
  let aligned: HTMLElement | null = null;
  let alignments = 0;
  let stable = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const stop = () => {
    clearTimeout(timer);
    for (const event of TAKE_OVER_EVENTS) window.removeEventListener(event, stop, { capture: true });
  };

  const step = () => {
    const shown = shownPlace(chain);
    if (!shown) {
      if (Date.now() - started < pageWait) timer = setTimeout(step, FIND_INTERVAL_MS);
      else stop();
      return;
    }
    const { element, depth } = shown;
    shownSince ??= Date.now();
    if (element !== aligned) {
      aligned = element;
      alignments = 0;
      stable = 0;
      openDetailsAround(element);
    }
    const before = Math.round(element.getBoundingClientRect().top);
    element.scrollIntoView({
      behavior: alignments === 0 ? 'smooth' : 'auto',
      block: element.matches('button, select') ? 'center' : 'start',
    });
    const after = Math.round(element.getBoundingClientRect().top);
    // Settled once an instant scroll no longer moves the element.
    stable = alignments > 0 && Math.abs(after - before) <= 2 ? stable + 1 : 0;
    alignments += 1;

    const complete = depth === chain.length - 1;
    const missing = !complete && Date.now() - shownSince >= CONTROL_WAIT_MS;
    if (missing || (complete && (stable >= 2 || alignments > MAX_ALIGNMENTS))) {
      stop();
      markLanded(element);
      if (missing) {
        toast.message(`“${chain.at(-1)!.label}” is not shown right now. This is where it appears: ${chain[depth]!.label}.`);
      }
      return;
    }
    timer = setTimeout(step, ALIGN_INTERVAL_MS);
  };

  for (const event of TAKE_OVER_EVENTS) window.addEventListener(event, stop, { capture: true, passive: true });
  step();
  return stop;
}

/** The nav entry of a place, and the provider row that opens itself and focuses its key field. */
function navStateOf(id: string): { section: string; provider: ProviderFocusRequest | null } {
  const ids = isSettingsPlaceId(id) ? settingsPlaceChain(id).map((place) => place.id) : [id];
  const row = ids.find((candidate) => candidate.startsWith(PROVIDER_ROW_ID_PREFIX));
  return row
    ? { section: 'providers', provider: { provider: row.slice(PROVIDER_ROW_ID_PREFIX.length), at: Date.now() } }
    : { section: ids[0]!, provider: null };
}

/** What the settings page does when a link to a place is opened (PAN-7826). */
export function useSettingsLanding() {
  // Deep links from other surfaces (e.g. the app-bar Low-cost mode pill), both
  // navigated-then-mounted (the pending request or the URL hash, PAN-6733) and
  // already open (the live event) — PAN-1600.
  const [initial] = useState(() => initialSettingsSection(window.location.hash));
  const [{ section: activeSection, provider: providerFocusRequest }, setNavState] = useState(() => navStateOf(initial ?? SETTINGS_PLACES[0].id));
  const stopLanding = useRef<(() => void) | null>(null);

  const landOn = (id: string) => {
    setNavState(navStateOf(id));
    stopLanding.current?.();
    stopLanding.current = startLanding(id);
  };
  const onRequest = useEffectEvent(landOn);

  useEffect(() => {
    // PAN-6770: a handled request is consumed, so it cannot replay on a later mount.
    consumePendingSettingsSection();
    if (initial) stopLanding.current = startLanding(initial);
    const unsubscribe = subscribeSettingsSection((id) => onRequest(id));
    return () => {
      unsubscribe();
      stopLanding.current?.();
    };
  }, [initial]);

  return { activeSection, landOn, providerFocusRequest };
}
