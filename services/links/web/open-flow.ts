/**
 * Pure logic for the Links Worker's two pages (PAN-6707 "Links Worker: page logic").
 *
 * `main.ts` is DOM wiring only; every decision — what to forward to, what text to show, whether
 * a typed address is valid — is made here, where it can be unit-tested without a browser.
 *
 * NFR-1 (a link's author cannot choose where a viewer is sent): `planOpen` reads the destination
 * origin only from `saved`, the value `readSavedOrigin` returns, and `saveOrigin`'s own argument
 * is only ever the address the viewer just submitted through `submitOrigin`. Nothing here reads
 * a `dashboard` parameter, `postMessage`, `document.referrer` or any other source.
 *
 * PAN-6723 adds the desktop choice: `overdeck.links.destination = "desktop"` sends links to the
 * desktop app as `overdeck://open?<link parameters>` and wins over a saved address. Only a click
 * sets it (`chooseDesktop`); saving an address or forgetting removes it.
 */
import type { CodeLinkParams } from "../../../packages/contracts/src/code-link.ts"
import {
  dashboardOpenUrl,
  DEFAULT_DASHBOARD_ORIGIN,
  desktopOpenUrl,
  normalizeDashboardOrigin,
  parseCodeLinkQuery,
} from "../../../packages/contracts/src/code-link.ts"

export const DASHBOARD_ORIGIN_KEY = "overdeck.links.dashboardOrigin"
/** PAN-6723 D-11: its own key, because `readSavedOrigin` keeps only an http(s) origin. */
export const DESTINATION_KEY = "overdeck.links.destination"
export const DESKTOP_DESTINATION = "desktop"

export interface KeyValueStore {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

/** The saved origin, or null when none, when it no longer normalizes to itself, or when storage throws. */
export function readSavedOrigin(store: KeyValueStore | null): string | null {
  try {
    const value = store?.getItem(DASHBOARD_ORIGIN_KEY) ?? null
    if (value === null) return null
    return normalizeDashboardOrigin(value) === value ? value : null
  } catch {
    return null
  }
}

/** True when this browser sends links to the desktop app; false when unset or storage throws. */
export function readDesktopChoice(store: KeyValueStore | null): boolean {
  try {
    return store?.getItem(DESTINATION_KEY) === DESKTOP_DESTINATION
  } catch {
    return false
  }
}

/** Saves the desktop choice; false when there is no store or it throws. */
export function chooseDesktop(store: KeyValueStore | null): boolean {
  try {
    if (!store) return false
    store.setItem(DESTINATION_KEY, DESKTOP_DESTINATION)
    return true
  } catch {
    return false
  }
}

/** false when there is no store or it throws. Saving an address replaces the desktop choice. */
export function saveOrigin(store: KeyValueStore | null, origin: string): boolean {
  try {
    if (!store) return false
    store.setItem(DASHBOARD_ORIGIN_KEY, origin)
    store.removeItem(DESTINATION_KEY)
    return true
  } catch {
    return false
  }
}

/** false when there is no store or it throws. Forgets the address and the desktop choice. */
export function forgetOrigin(store: KeyValueStore | null): boolean {
  try {
    if (!store) return false
    store.removeItem(DASHBOARD_ORIGIN_KEY)
    store.removeItem(DESTINATION_KEY)
    return true
  } catch {
    return false
  }
}

export function describeLinkTarget(params: CodeLinkParams): string {
  if (params.path === "") return `the root of ${params.repo}`
  return `${params.path}${params.line ? `, line ${params.line}` : ""} from ${params.repo}`
}

export type OpenPlan =
  | { kind: "invalid"; status: string }
  | { kind: "choose"; params: CodeLinkParams; status: string; target: string; suggestion: string; desktopUrl: string }
  | { kind: "forward"; url: string; status: string }
  | { kind: "desktop"; url: string; status: string }

/** What `/open` should do with this fragment, the browser's saved origin (if any) and its desktop choice. */
export function planOpen(hash: string, saved: string | null, desktop = false): OpenPlan {
  const params = hash.length > 1 ? parseCodeLinkQuery(hash) : null
  if (params === null) return { kind: "invalid", status: "This isn't a valid Overdeck code link, so nothing was opened." }

  const target = describeLinkTarget(params)
  if (desktop) {
    return { kind: "desktop", url: desktopOpenUrl(params), status: `Opening ${target} in the Overdeck desktop app…` }
  }
  if (saved !== null) {
    return { kind: "forward", url: dashboardOpenUrl(params, saved), status: `Opening ${target} in your Overdeck at ${saved}…` }
  }
  return {
    kind: "choose",
    params,
    status: "Where does Overdeck run in this browser?",
    target: `Open ${target} in your Overdeck.`,
    suggestion: DEFAULT_DASHBOARD_ORIGIN,
    desktopUrl: desktopOpenUrl(params),
  }
}

export type OriginSubmit = { ok: true; origin: string } | { ok: false; error: string }

export function submitOrigin(input: string): OriginSubmit {
  const origin = normalizeDashboardOrigin(input)
  if (origin === null) {
    return { ok: false, error: "Enter an address that starts with http:// or https://, such as http://localhost:3011." }
  }
  return { ok: true, origin }
}

export function homeStatus(saved: string | null, desktop = false): string {
  if (desktop) return "Overdeck links you open in this browser go to the Overdeck desktop app."
  if (saved !== null) return `Overdeck links you open in this browser go to ${saved}.`
  return "This browser has no Overdeck address yet. The first link you open asks for it."
}

export function SAVED_TEXT(origin: string): string {
  return `Saved. Overdeck links in this browser now open at ${origin}.`
}

export const DESKTOP_SAVED_TEXT = "Saved. Overdeck links in this browser now open in the Overdeck desktop app."
export const FORGOTTEN_TEXT = "Forgotten. The next Overdeck link you open asks for the address again."
export const STORAGE_BLOCKED_TEXT = "This browser didn't let the page remember the address."
