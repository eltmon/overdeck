/**
 * DOM wiring for the Links Worker's pages (PAN-6707). All decisions live in `open-flow.ts`; this
 * file only reads the DOM, calls those pure functions, and writes the result back with
 * `textContent`/`href` — never `innerHTML`.
 *
 * NFR-1 (a link's author cannot choose where a viewer is sent): this script never reads
 * `document.referrer`, `location.search` or `window.name`, and adds no `message` listener.
 * D-8: `location.replace`, never `location.assign`, so Back from the dashboard does not land
 * on this page again to forward a second time.
 *
 * PAN-6723: the desktop choice hands `overdeck://open?…` to the browser, which passes it to the
 * OS. The page stays on screen, so it shows a manual link and a way back to a dashboard address.
 * Only a click on `#choose-desktop` or `#use-desktop` sets the choice.
 */
import {
  chooseDesktop,
  DESKTOP_SAVED_TEXT,
  FORGOTTEN_TEXT,
  forgetOrigin,
  homeStatus,
  planOpen,
  readDesktopChoice,
  readSavedOrigin,
  SAVED_TEXT,
  saveOrigin,
  STORAGE_BLOCKED_TEXT,
  submitOrigin,
} from "./open-flow.ts"
import { dashboardOpenUrl, DEFAULT_DASHBOARD_ORIGIN } from "../../../packages/contracts/src/code-link.ts"
import type { KeyValueStore } from "./open-flow.ts"

function store(): KeyValueStore | null {
  try {
    return window.localStorage
  } catch {
    return null
  }
}

function byId<T extends Element>(id: string): T {
  const el = document.getElementById(id)
  if (el === null) throw new Error(`missing element #${id}`)
  return el as unknown as T
}

function wireOrigin(form: HTMLFormElement, input: HTMLInputElement, error: HTMLElement, onValid: (origin: string) => void): void {
  form.addEventListener("submit", (event) => {
    event.preventDefault()
    const result = submitOrigin(input.value)
    if (!result.ok) {
      error.textContent = result.error
      error.hidden = false
      return
    }
    error.hidden = true
    onValid(result.origin)
  })
}

/** Shows the desktop hand-off state and hands the `overdeck://` link to the browser. */
function handToDesktop(status: HTMLElement, statusText: string, url: string): void {
  const desktopSection = byId<HTMLElement>("desktop")
  const desktopLink = byId<HTMLAnchorElement>("desktop-link")
  status.textContent = statusText
  desktopLink.href = url
  desktopSection.hidden = false
  location.replace(url)
}

function wireOpenPage(): void {
  const status = byId<HTMLElement>("status")
  const plan = planOpen(location.hash, readSavedOrigin(store()), readDesktopChoice(store()))
  status.textContent = plan.status

  if (plan.kind === "invalid") return

  if (plan.kind === "desktop") {
    handToDesktop(status, plan.status, plan.url)
    return
  }

  if (plan.kind === "forward") {
    const forwardSection = byId<HTMLElement>("forward")
    const forwardLink = byId<HTMLAnchorElement>("forward-link")
    forwardLink.href = plan.url
    forwardSection.hidden = false
    location.replace(plan.url)
    return
  }

  const choose = byId<HTMLElement>("choose")
  const target = byId<HTMLElement>("choose-target")
  const input = byId<HTMLInputElement>("origin-input")
  const form = byId<HTMLFormElement>("origin-form")
  const error = byId<HTMLElement>("origin-error")

  choose.hidden = false
  target.textContent = plan.target
  input.value = plan.suggestion
  input.focus()

  wireOrigin(form, input, error, (origin) => {
    saveOrigin(store(), origin)
    location.replace(dashboardOpenUrl(plan.params, origin))
  })

  byId<HTMLButtonElement>("choose-desktop").addEventListener("click", () => {
    chooseDesktop(store())
    choose.hidden = true
    handToDesktop(status, planOpen(location.hash, null, true).status, plan.desktopUrl)
  })
}

function wireHomePage(): void {
  const current = byId<HTMLElement>("current")
  const input = byId<HTMLInputElement>("origin-input")
  const form = byId<HTMLFormElement>("origin-form")
  const error = byId<HTMLElement>("origin-error")
  const forget = byId<HTMLButtonElement>("forget")
  const saved = byId<HTMLElement>("saved")

  const existing = readSavedOrigin(store())
  const desktop = readDesktopChoice(store())
  current.textContent = homeStatus(existing, desktop)
  input.value = existing ?? DEFAULT_DASHBOARD_ORIGIN
  forget.hidden = existing === null && !desktop

  wireOrigin(form, input, error, (origin) => {
    if (saveOrigin(store(), origin)) {
      saved.textContent = SAVED_TEXT(origin)
      saved.hidden = false
      current.textContent = homeStatus(origin)
      forget.hidden = false
    } else {
      saved.textContent = STORAGE_BLOCKED_TEXT
      saved.hidden = false
    }
  })

  byId<HTMLButtonElement>("use-desktop").addEventListener("click", () => {
    if (chooseDesktop(store())) {
      saved.textContent = DESKTOP_SAVED_TEXT
      saved.hidden = false
      current.textContent = homeStatus(null, true)
      forget.hidden = false
    } else {
      saved.textContent = STORAGE_BLOCKED_TEXT
      saved.hidden = false
    }
  })

  forget.addEventListener("click", () => {
    forgetOrigin(store())
    current.textContent = homeStatus(null)
    saved.textContent = FORGOTTEN_TEXT
    saved.hidden = false
    forget.hidden = true
  })
}

const page = document.body.dataset.page
if (page === "open") wireOpenPage()
else if (page === "home") wireHomePage()
