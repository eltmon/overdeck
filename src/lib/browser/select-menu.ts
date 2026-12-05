// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/ServerBrowser.ts @ c60c07ab2a1
/**
 * Native `<select>` popups as Overdeck-drawn menus (PAN-6038, FR-9, T3-12, PRD §6.5). Chromium
 * draws a select's popup outside the page, where the screencast never sees it, so a controller's
 * left press on a dropdown select is guarded: the page's own handlers run, the native popup does
 * not open, and on release the visible options and the select's box go to that viewer as a
 * `selectMenu`. Choosing an option sets it and fires bubbling `input` and `change`.
 *
 * Ported from t3code's select constants and scripts (ServerBrowser.ts lines 180–269),
 * `guardSelectPress`/`offerSelectMenu`/`releaseSelectHandle` (3384–3425) and the `selectMenu`
 * input (3621–3635). Multiple selects, list boxes (`size > 1`), disabled selects, customizable
 * (`appearance: base-select`) selects and selects with more than 10 000 options keep the real
 * press. Overdeck adds `installSelectMenuWithdrawal`: a main-frame navigation ends every offer.
 */
import { randomUUID } from 'node:crypto';

import { BROWSER_SELECT_MENU_LABEL_LIMIT, BROWSER_SELECT_MENU_OPTION_LIMIT, type BrowserViewerOutput } from '@overdeck/contracts';
import type { CDPSession } from 'playwright-core';

import type { ServerTab, ViewerState } from './host-types.js';
import { withdrawSelectMenu } from './tab-control.js';

const noop = () => undefined;

/**
 * Guards the dropdown select at a viewport point so the trusted press that follows runs page
 * handlers, then is cancelled after them; `pressed` records whether the page cancelled it first.
 * Returns null where the native popup should open, including selects in frames.
 */
const GUARD_SELECT_AT_POINT_SCRIPT = `(x, y, optionLimit) => {
  let element = document.elementFromPoint(x, y);
  while (element && element.shadowRoot) {
    const inner = element.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === element) break;
    element = inner;
  }
  if (element && element.tagName === "OPTION") element = element.closest("select");
  if (!element || element.tagName !== "SELECT") return null;
  if (element.multiple || element.size > 1 || element.matches(":disabled")) return null;
  // A customizable select draws its picker in the page, where the stream already shows it.
  if (
    getComputedStyle(element).appearance === "base-select" &&
    getComputedStyle(element, "::picker(select)").appearance === "base-select"
  )
    return null;
  if (element.options.length > optionLimit) return null;
  const state = { select: element, pressed: false, cancelled: false };
  let settled = false;
  const settle = (event) => {
    if (settled || !event.composedPath().includes(element)) return;
    settled = true;
    state.pressed = !event.defaultPrevented;
    Event.prototype.preventDefault.call(event);
    if (state.pressed) element.focus({ preventScroll: true });
  };
  // A page that stops the press keeps it from the bubbling guard, so stopping it settles it;
  // the page may still cancel it afterwards, which cancelled records.
  const watch = (event) => {
    event.preventDefault = function () {
      if (this.composedPath().includes(element)) state.cancelled = true;
      return Event.prototype.preventDefault.call(this);
    };
    for (const name of ["stopPropagation", "stopImmediatePropagation"]) {
      const stop = event[name];
      event[name] = function () {
        settle(this);
        return stop.call(this);
      };
    }
  };
  addEventListener("mousedown", watch, true);
  addEventListener("mousedown", settle);
  state.stop = () => {
    removeEventListener("mousedown", watch, true);
    removeEventListener("mousedown", settle);
  };
  return state;
}`;

/** Describes a pressed select in viewport CSS px and keeps the offered options. */
const OFFER_SELECT_MENU_SCRIPT = `function (labelLimit, optionLimit) {
  const select = this.select;
  // Page handlers ran in between: they may have added options or removed the select.
  if (!this.pressed || this.cancelled || !select.isConnected || !select.ownerDocument.defaultView) return null;
  if (select.options.length > optionLimit) return null;
  const { left, top, width, height } = select.getBoundingClientRect();
  const view = select.ownerDocument.defaultView;
  const shown = (element) => !element.hidden && view.getComputedStyle(element).display !== "none";
  this.offered = Array.from(select.options).filter(
    (option) => shown(option) && (option.parentElement.tagName !== "OPTGROUP" || shown(option.parentElement)),
  );
  return {
    options: this.offered.map((option) => ({
      label: option.label.slice(0, labelLimit).replace(/[\\uD800-\\uDBFF]$/u, ""),
      disabled: option.matches(":disabled"),
    })),
    selectedIndex: this.offered.indexOf(select.options[select.selectedIndex]),
    x: left,
    y: top,
    width,
    height,
  };
}`;

const CHOOSE_SELECT_OPTION_SCRIPT = `function (index) {
  const { select, offered } = this;
  const option = offered && offered[index];
  if (!option || !option.isConnected || !select.ownerDocument.defaultView || option.closest("select") !== select) return;
  if (option.matches(":disabled") || select.matches(":disabled") || option.selected) return;
  option.selected = true;
  select.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  select.dispatchEvent(new Event("change", { bubbles: true }));
}`;

/** Releases a remote select handle unless the viewer still holds it as its press or its offer. */
export const releaseSelectHandle = (viewer: ViewerState, session: CDPSession, objectId: string) => {
  if (objectId === viewer.selectPress || objectId === viewer.selectMenu?.objectId) return;
  void session.send('Runtime.releaseObject', { objectId }).catch(noop);
};

/** Guards the select under a left press; returns its handle, or null where no select is guarded. */
export const guardSelectPress = async (session: CDPSession, x: number, y: number): Promise<string | null> => {
  const { result } = await session.send('Runtime.evaluate', {
    expression: `(${GUARD_SELECT_AT_POINT_SCRIPT})(${x}, ${y}, ${BROWSER_SELECT_MENU_OPTION_LIMIT})`,
  });
  return result.objectId ?? null;
};

/** Removes the guard's listeners after the dispatched press. */
export const stopSelectGuard = (session: CDPSession, objectId: string) =>
  session.send('Runtime.callFunctionOn', { objectId, functionDeclaration: 'function () { this.stop(); }' }).then(noop, noop);

// Offered after the release, so options a page adds or replaces on mousedown or click count.
export const offerSelectMenu = async (viewer: ViewerState, objectId: string): Promise<void> => {
  const session = viewer.session;
  const described = await session
    .send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: OFFER_SELECT_MENU_SCRIPT,
      arguments: [{ value: BROWSER_SELECT_MENU_LABEL_LIMIT }, { value: BROWSER_SELECT_MENU_OPTION_LIMIT }],
      returnByValue: true,
    })
    .catch(() => null);
  const menu = described?.result.value as Omit<Extract<BrowserViewerOutput, { type: 'selectMenu' }>, 'type' | 'id'> | null | undefined;
  if (!menu) return;
  const previous = viewer.selectMenu;
  viewer.selectMenu = { id: randomUUID(), objectId, session };
  if (previous) releaseSelectHandle(viewer, previous.session, previous.objectId);
  viewer.push({ type: 'selectMenu', id: viewer.selectMenu.id, ...menu });
};

/** The viewer chose option `index` of its offered menu `id`; any other id is ignored. */
export const chooseSelectOption = async (viewer: ViewerState, id: string, index: number): Promise<void> => {
  const offer = viewer.selectMenu;
  if (!offer || offer.id !== id) return;
  viewer.selectMenu = null;
  await offer.session
    .send('Runtime.callFunctionOn', {
      objectId: offer.objectId,
      functionDeclaration: CHOOSE_SELECT_OPTION_SCRIPT,
      arguments: [{ value: index }],
      userGesture: true,
    })
    .catch(noop);
  releaseSelectHandle(viewer, offer.session, offer.objectId);
};

/** A main-frame navigation replaces the document, so every offered menu ends. */
export const installSelectMenuWithdrawal = (tab: ServerTab) => {
  tab.page.on('framenavigated', (frame) => {
    if (frame !== tab.page.mainFrame()) return;
    for (const viewer of tab.viewerSet) withdrawSelectMenu(viewer);
  });
};
