/**
 * Keeps where a phone screen was scrolled to and which control had the focus, and brings both back when
 * the screen opens again (PAN-7945): after Back, when its tab opens again, and after a page load.
 */
import { useLayoutEffect, type RefObject } from 'react';

import { keepPhonePlace, phonePlace, type PhonePlace } from './phoneHistory';

const CONTROLS = 'button, a[href], input, select, textarea, summary, [tabindex]:not([tabindex="-1"])';
/** A row says with one of these what it is, so it is found again when the order of the list changed. */
const ROW_IDS = ['data-conversation-name', 'data-issue-id', 'data-subject-id', 'data-entry-id', 'data-phone-item'];
/** How long rows that are still being read may move the screen. */
const RESTORE_MS = 5_000;
const PERSON_ACTS = ['pointerdown', 'touchstart', 'wheel', 'keydown'] as const;

/** The control of `target`: the row it is in, by its id, and its position there. No text of the screen. */
export function describeControl(screen: Element, target: EventTarget | null): string | null {
  const control = target instanceof Element ? target.closest(CONTROLS) : null;
  if (!control || !screen.contains(control)) return null;
  const row = control.closest(ROW_IDS.map((id) => `[${id}]`).join(', '));
  const id = row && screen.contains(row) ? ROW_IDS.find((name) => row.hasAttribute(name)) : undefined;
  const holder = id ? row! : screen;
  return JSON.stringify([id ?? null, id ? row!.getAttribute(id) : null, controlsOf(holder).indexOf(control)]);
}

const controlsOf = (holder: Element): Element[] => [...(holder.matches(CONTROLS) ? [holder] : []), ...holder.querySelectorAll(CONTROLS)];

export function findControl(screen: Element, described: string): HTMLElement | null {
  const [id, value, index] = JSON.parse(described) as [string | null, string | null, number];
  const holder = id ? screen.querySelector(`[${id}="${CSS.escape(value ?? '')}"]`) : screen;
  const control = holder ? controlsOf(holder)[index] : undefined;
  return control instanceof HTMLElement ? control : null;
}

/** `key` names the place on screen; `scroller` is the element that scrolls it. */
export function usePhonePlace(scroller: RefObject<HTMLElement | null>, key: string): void {
  useLayoutEffect(() => {
    const screen = scroller.current;
    if (!screen) return;
    const saved = phonePlace(key);
    let place: PhonePlace = saved ?? { scrollTop: 0, focus: null };
    let restoring = saved !== undefined;
    let focused = false;
    const restore = () => {
      if (!restoring || !saved) return;
      screen.scrollTo({ top: saved.scrollTop });
      // Only when the focus went away with the page before: a tab that somebody pressed keeps it.
      if (focused || saved.focus === null || (document.activeElement && document.activeElement !== document.body)) return;
      const control = findControl(screen, saved.focus);
      control?.focus({ preventScroll: true });
      focused = control !== null;
    };
    const stop = () => {
      restoring = false;
      rows.disconnect();
    };
    const rows = new MutationObserver(restore);
    screen.scrollTo({ top: place.scrollTop });
    restore();
    // Once more after the screen's own first effects, which may scroll too.
    const frame = requestAnimationFrame(restore);
    const timer = setTimeout(stop, RESTORE_MS);
    if (restoring) rows.observe(screen, { childList: true, subtree: true });

    const onScroll = () => {
      if (!restoring) place = { ...place, scrollTop: screen.scrollTop };
    };
    const onControl = (event: Event) => {
      const focus = describeControl(screen, event.target);
      if (focus) place = { ...place, focus };
    };
    const save = () => keepPhonePlace(key, place);
    screen.addEventListener('scroll', onScroll, { passive: true });
    // A tap focuses no button on an iPhone, so the tap counts as well. Before React's own handlers.
    screen.addEventListener('click', onControl, true);
    screen.addEventListener('focusin', onControl);
    for (const name of PERSON_ACTS) window.addEventListener(name, stop, { capture: true, passive: true });
    window.addEventListener('pagehide', save);
    return () => {
      stop();
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      screen.removeEventListener('scroll', onScroll);
      screen.removeEventListener('click', onControl, true);
      screen.removeEventListener('focusin', onControl);
      for (const name of PERSON_ACTS) window.removeEventListener(name, stop, { capture: true });
      window.removeEventListener('pagehide', save);
      save();
    };
  }, [scroller, key]);
}
