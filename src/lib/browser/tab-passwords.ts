// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/main/browser-passwords/browser-password-guest-service.ts @ 4fca6c96e54d443511c4e71eb85c4fb7f1fe2ff7
// upstream: src/main/browser-passwords/browser-password-save-prompts.ts @ 4fca6c96e54d443511c4e71eb85c4fb7f1fe2ff7
//
// PAN-6046: adapted onto a TabChromeFeature: CDP binding and isolated world instead of Electron IPC, person-only outputs, prompt kept 5 minutes for the key icon.
/**
 * Saved passwords on the server tab (PAN-6046 PRD WI-10, D-6, D-7, D-8, D-10, §5.3–§5.5).
 *
 * A port of Orca's guest service (`browser-password-guest-service.ts`) and save prompts
 * (`browser-password-save-prompts.ts`) onto a `TabChromeFeature`:
 *
 *   - install: unless the host has no password port or the tab is Incognito, adds the world-scoped
 *     binding `__overdeckPasswordsReport` and the detector bundle (isolated world
 *     `overdeck-passwords`, top frame only). Availability is checked each time a save would be
 *     offered or a fill run, so a keyring unlocked later works without reopening the tab.
 *   - reports: accepted only from the main frame's `overdeck-passwords` context, resolved with
 *     `Page.createIsolatedWorld` and dropped at each main-frame navigation (H-3). The origin is the
 *     main frame's URL, never the payload. `typed`, `submitted` and `fieldFocused` count only while a
 *     person viewer controls the tab (D-7): an agent's typing is never offered for saving and an
 *     agent never sees a fill dropdown.
 *   - the login tracker hears the main frame's navigations (§5.5); a login that worked becomes one
 *     save prompt per tab, kept 5 minutes so the omnibox key icon can reopen it (D-10). The captured
 *     password stays in this module's memory (H-4); only the controller may answer.
 *   - a focused login field gets a `passwordField` output with the matching logins (exact origin
 *     first); a fill from the controlling person re-checks the ticket (when fills need the system
 *     password), the origin and the entry, then hands the password to the detector.
 *
 * Password outputs go to person viewers only (D-8). No output, event or log line carries a password.
 */
import { randomUUID } from 'node:crypto';
import {
  INCOGNITO_BROWSER_PROFILE_ID,
  type BrowserPasswordFieldState,
  type BrowserPasswordFillFailureReason,
  type BrowserPasswordFillResult,
  type BrowserPasswordGuestFieldFocused,
  type BrowserPasswordSavePrompt,
  type BrowserPasswordSuggestion,
  type BrowserViewerOutput,
} from '@overdeck/contracts';
import { Effect } from 'effect';
import type { Request, Response } from 'playwright-core';

import { PASSWORD_DETECTOR_SOURCE } from './design/password-detector.generated.js';
import type { BrowserPasswordHostPort, ChromeInput, ServerTab, TabChromeFeature, ViewerHandle } from './host-types.js';
import { BrowserPasswordLoginTracker, type BrowserPasswordSucceededLogin } from './passwords/login-tracker.js';
import { toBrowserPasswordOrigin } from './passwords/origin.js';
import {
  readBrowserPasswordCapture,
  readBrowserPasswordFieldFocused,
  readBrowserPasswordFillResult,
  readBrowserPasswordFormSummaries,
  readBrowserPasswordReport,
  readBrowserPasswordSubmitted,
  readBrowserPasswordToken,
} from './passwords/payloads.js';
import { decideBrowserPasswordSave } from './passwords/save-decision.js';
import { controllingViewer } from './tab-control.js';

export const PASSWORDS_WORLD = 'overdeck-passwords';
export const PASSWORDS_REPORT_BINDING = '__overdeckPasswordsReport';
/** Chrome keeps the save offer reachable from the key icon until the user moves on; five minutes here (Orca). */
export const SAVE_PROMPT_TTL_MS = 5 * 60 * 1000;
export const FILL_REPLY_TIMEOUT_MS = 3_000;
/** The contract's limit on a field token; the detector's are 32 hex characters. */
const MAX_FIELD_TOKEN = 200;

const ENABLE_FUNCTION =
  'function (options) { if (globalThis.__overdeckPasswords) globalThis.__overdeckPasswords.enable(options); }';
const FILL_FUNCTION =
  'function (request) { if (globalThis.__overdeckPasswords) globalThis.__overdeckPasswords.fill(request); }';

interface PendingPrompt {
  readonly prompt: BrowserPasswordSavePrompt;
  readonly password: string;
  readonly existingEntryId: string | null;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface FocusedField extends BrowserPasswordFieldState {
  /** The page origin the suggestions were matched for. */
  readonly origin: string;
  readonly viewerId: string;
}

interface PendingFill {
  readonly resolve: (result: BrowserPasswordFillResult) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface PasswordTabState {
  readonly port: BrowserPasswordHostPort;
  readonly tracker: BrowserPasswordLoginTracker;
  /** The main frame's CDP id (stable across its navigations); read at install. */
  mainFrameId: string | null;
  /** The main frame's `overdeck-passwords` context; null until resolved, and again after each main-frame navigation. */
  contextId: number | null;
  /** Counts main-frame navigations, so a context resolved for an older document is not cached. */
  documentGeneration: number;
  /** `Page.frameRequestedNavigation` for the main frame: the page itself started the next load. */
  rendererRequested: boolean;
  prompt: PendingPrompt | null;
  field: FocusedField | null;
  /** The field a navigation or blur closed, so a late fill for it answers why (origin-changed). */
  lastField: FocusedField | null;
  readonly fills: Map<string, PendingFill>;
  disposed: boolean;
}

const states = new WeakMap<ServerTab, PasswordTabState>();

/** True when a person's dashboard session controls the tab (D-7, D-8). */
const personControls = (tab: ServerTab): ViewerHandle | null => {
  const controller = controllingViewer(tab);
  return controller !== undefined && controller.person && controller.canOperate ? controller : null;
};

const pushToPersons = (tab: ServerTab, output: BrowserViewerOutput): void => {
  if (tab.closing) return;
  for (const viewer of tab.viewerSet) if (viewer.person) viewer.push(output);
};

const pageOriginOf = (tab: ServerTab): string | null => toBrowserPasswordOrigin(tab.page.url());

const isMainNavigation = (tab: ServerTab, request: Request): boolean =>
  request.isNavigationRequest() && request.frame() === tab.page.mainFrame();

async function mainFrameIdOf(tab: ServerTab): Promise<string | null> {
  const tree = (await tab.cdp.send('Page.getFrameTree')) as { frameTree?: { frame?: { id?: string } } };
  const frameId = tree.frameTree?.frame?.id;
  return typeof frameId === 'string' ? frameId : null;
}

async function resolveContext(tab: ServerTab, state: PasswordTabState): Promise<number | null> {
  if (state.contextId !== null) return state.contextId;
  const generation = state.documentGeneration;
  state.mainFrameId ??= await mainFrameIdOf(tab);
  const frameId = state.mainFrameId;
  if (frameId === null) return null;
  // Returns the frame's existing `overdeck-passwords` world, the one the detector runs in.
  const world = (await tab.cdp.send('Page.createIsolatedWorld', { frameId, worldName: PASSWORDS_WORLD })) as {
    executionContextId?: number;
  };
  const id = typeof world.executionContextId === 'number' ? world.executionContextId : null;
  if (generation === state.documentGeneration) state.contextId = id;
  return id;
}

async function callInWorld(
  tab: ServerTab,
  state: PasswordTabState,
  functionDeclaration: string,
  argument: unknown,
): Promise<boolean> {
  const executionContextId = await resolveContext(tab, state).catch(() => null);
  if (executionContextId === null) return false;
  await tab.cdp.send('Runtime.callFunctionOn', {
    functionDeclaration,
    executionContextId,
    arguments: [{ value: argument }],
    returnByValue: true,
  });
  return true;
}

/** Turns detection on for the current document (Orca: on every dom-ready). */
function enableDetector(tab: ServerTab, state: PasswordTabState): void {
  void callInWorld(tab, state, ENABLE_FUNCTION, { reportPageForms: state.tracker.wantsPageForms() }).catch(
    () => undefined,
  );
}

function clearField(tab: ServerTab, state: PasswordTabState): void {
  const field = state.field;
  if (!field) return;
  state.field = null;
  state.lastField = field;
  for (const viewer of tab.viewerSet) {
    if (viewer.id === field.viewerId) viewer.push({ type: 'passwordField', field: null });
  }
}

function closePrompt(tab: ServerTab, state: PasswordTabState): void {
  const pending = state.prompt;
  if (!pending) return;
  state.prompt = null;
  clearTimeout(pending.timer);
  pushToPersons(tab, { type: 'passwordSavePrompt', prompt: null });
}

/** Orca `offerBrowserPasswordSave`: offers to save or update a login that worked, unless it is already saved or the site said never. */
async function offerSave(tab: ServerTab, state: PasswordTabState, login: BrowserPasswordSucceededLogin): Promise<void> {
  const { port } = state;
  if (!port.settings().offerToSave) return;
  const password = login.capture.newPassword ?? login.capture.password;
  if (!password || !(await port.availability()).available) return;
  const vault = port.vaultFor(tab.profileId);
  if (!vault) return;
  const never = await vault.isNever(login.origin);
  if (!never.ok || never.value) return;
  const matches = await vault.findForOrigin(login.origin);
  if (!matches.ok) return;
  const saved: { id: string; username: string; password: string }[] = [];
  for (const entry of matches.value.exact) {
    const stored = await vault.getPassword(entry.id);
    if (stored.ok) saved.push({ id: entry.id, username: entry.username, password: stored.value });
  }
  const decision = decideBrowserPasswordSave({
    username: login.username,
    password,
    formKind: login.capture.kind,
    saved,
  });
  if (decision.kind === 'none') {
    if (decision.usedEntryId) await vault.markUsed(decision.usedEntryId);
    return;
  }
  if (state.disposed || tab.closing) return;
  const profileName = await port.profileName(tab.profileId).catch(() => tab.profileId);
  // One offer per tab: a newer login replaces the one the user has not answered yet.
  closePrompt(tab, state);
  const prompt: BrowserPasswordSavePrompt = {
    promptId: randomUUID(),
    origin: login.origin,
    username: decision.username,
    mode: decision.kind,
    profileName,
    expiresAt: new Date(Date.now() + SAVE_PROMPT_TTL_MS).toISOString(),
  };
  state.prompt = {
    prompt,
    password: decision.password,
    existingEntryId: decision.kind === 'update' ? decision.entryId : null,
    timer: setTimeout(() => {
      if (state.prompt?.prompt.promptId === prompt.promptId) closePrompt(tab, state);
    }, SAVE_PROMPT_TTL_MS),
  };
  pushToPersons(tab, { type: 'passwordSavePrompt', prompt });
}

/** Orca `showSuggestions`: the matching logins for a focused login field, to the controlling person. */
async function showSuggestions(
  tab: ServerTab,
  state: PasswordTabState,
  origin: string,
  focused: BrowserPasswordGuestFieldFocused,
): Promise<void> {
  // No password generation, so a new-password field has nothing to offer.
  if (focused.role === 'new-password' || focused.fieldToken.length > MAX_FIELD_TOKEN) return;
  if (!(await state.port.availability()).available) return;
  const vault = state.port.vaultFor(tab.profileId);
  const matches = vault ? await vault.findForOrigin(origin) : null;
  if (!matches?.ok) return;
  const suggestions: BrowserPasswordSuggestion[] = [
    ...matches.value.exact.map((entry) => ({ entry, exactOrigin: true })),
    ...matches.value.sameSite.map((entry) => ({ entry, exactOrigin: false })),
  ].map(({ entry, exactOrigin }) => ({
    entryId: entry.id,
    username: entry.username,
    origin: entry.origin,
    exactOrigin,
  }));
  const controller = personControls(tab);
  if (suggestions.length === 0 || !controller || pageOriginOf(tab) !== origin) return;
  const field: BrowserPasswordFieldState = {
    fieldToken: focused.fieldToken,
    role: focused.role,
    rect: focused.rect,
    suggestions,
  };
  state.field = { ...field, origin, viewerId: controller.id };
  controller.push({ type: 'passwordField', field });
}

async function onReport(
  tab: ServerTab,
  state: PasswordTabState,
  payload: string,
  executionContextId: unknown,
): Promise<void> {
  const report = readBrowserPasswordReport(payload);
  if (!report || state.disposed) return;
  const expected = await resolveContext(tab, state).catch(() => null);
  // Only the main frame's own world speaks for the page (D-6).
  if (expected === null || executionContextId !== expected) return;
  const origin = pageOriginOf(tab);
  if (!origin) return;
  const { tracker } = state;
  switch (report.kind) {
    case 'pageForms': {
      const forms = readBrowserPasswordFormSummaries(report.payload);
      if (forms) tracker.pageForms(forms);
      return;
    }
    case 'formGone': {
      const formSignature = readBrowserPasswordToken(report.payload, 'formSignature');
      if (formSignature) tracker.formGone(formSignature);
      return;
    }
    case 'fillResult': {
      const result = readBrowserPasswordFillResult(report.payload);
      const pending = result ? state.fills.get(result.requestId) : undefined;
      if (result && pending) {
        state.fills.delete(result.requestId);
        clearTimeout(pending.timer);
        pending.resolve(result);
      }
      return;
    }
    case 'fieldBlurred': {
      const fieldToken = readBrowserPasswordToken(report.payload, 'fieldToken');
      if (fieldToken && state.field?.fieldToken === fieldToken) clearField(tab, state);
      return;
    }
    default:
      break;
  }
  // D-7: only a person's own typing is offered for saving or gets a fill dropdown.
  if (!personControls(tab)) return;
  if (report.kind === 'typed') {
    const capture = readBrowserPasswordCapture(report.payload);
    if (capture) tracker.typed(origin, capture);
  } else if (report.kind === 'submitted') {
    const submitted = readBrowserPasswordSubmitted(report.payload);
    if (submitted) tracker.submitted(origin, submitted);
  } else if (report.kind === 'fieldFocused') {
    const focused = readBrowserPasswordFieldFocused(report.payload);
    if (focused) await showSuggestions(tab, state, origin, focused);
  }
}

async function install(
  tab: ServerTab,
  internals: Parameters<NonNullable<TabChromeFeature['install']>>[1],
): Promise<void> {
  const port = internals.passwords;
  if (!port || tab.profileId === INCOGNITO_BROWSER_PROFILE_ID) return;
  const state: PasswordTabState = {
    port,
    tracker: new BrowserPasswordLoginTracker({
      onLoginSucceeded: (login) =>
        void offerSave(tab, state, login).catch((error) =>
          internals.warn('[browser] password save offer failed:', error),
        ),
      schedule: (delayMs, run) => {
        const timer = setTimeout(run, delayMs);
        return () => clearTimeout(timer);
      },
      now: Date.now,
    }),
    mainFrameId: null,
    contextId: null,
    documentGeneration: 0,
    rendererRequested: false,
    prompt: null,
    field: null,
    lastField: null,
    fills: new Map(),
    disposed: false,
  };
  states.set(tab, state);

  tab.cdp.on('Runtime.bindingCalled', (event: { name?: string; payload?: unknown; executionContextId?: unknown }) => {
    if (event.name !== PASSWORDS_REPORT_BINDING || typeof event.payload !== 'string') return;
    void onReport(tab, state, event.payload, event.executionContextId).catch(() => undefined);
  });
  tab.cdp.on('Page.frameRequestedNavigation', (event: { frameId?: string }) => {
    if (state.mainFrameId !== null && event.frameId === state.mainFrameId) state.rendererRequested = true;
  });
  tab.page.on('request', (request: Request) => {
    // A redirect continues the same navigation.
    if (!isMainNavigation(tab, request) || (request.redirectedFrom?.() ?? null) !== null) return;
    clearField(tab, state);
    // Address-bar, back/forward and reload loads are browser-initiated; page navigations are not.
    state.tracker.navigationStarted(state.rendererRequested);
    state.rendererRequested = false;
  });
  tab.page.on('response', (response: Response) => {
    if (isMainNavigation(tab, response.request())) state.tracker.navigated(response.status());
  });
  tab.page.on('requestfailed', (request: Request) => {
    if (isMainNavigation(tab, request)) state.tracker.navigationFailed();
  });
  tab.page.on('framenavigated', (frame) => {
    if (frame !== tab.page.mainFrame()) return;
    // H-3: each document has its own isolated-world context.
    state.documentGeneration += 1;
    state.contextId = null;
  });
  tab.page.on('domcontentloaded', () => {
    state.tracker.documentReady();
    enableDetector(tab, state);
  });

  // Scripts for new documents run only while the session's Page domain is on.
  await tab.cdp.send('Page.enable');
  await tab.cdp.send('Runtime.enable');
  state.mainFrameId = await mainFrameIdOf(tab);
  // World-scoped, so page script can neither see nor call it.
  await tab.cdp.send('Runtime.addBinding', { name: PASSWORDS_REPORT_BINDING, executionContextName: PASSWORDS_WORLD });
  await tab.cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: PASSWORD_DETECTOR_SOURCE,
    worldName: PASSWORDS_WORLD,
    runImmediately: true,
  });
  // The document already loaded before install gets enabled now.
  enableDetector(tab, state);
}

async function answerSavePrompt(
  tab: ServerTab,
  state: PasswordTabState,
  message: Extract<ChromeInput, { type: 'passwordSaveAnswer' }>,
): Promise<void> {
  const pending = state.prompt;
  if (!pending || pending.prompt.promptId !== message.promptId) return;
  // Not now: the dialog hides; the offer stays for the key icon until it expires (D-10).
  if (message.action === 'dismiss') return;
  closePrompt(tab, state);
  if (!(await state.port.availability()).available) return;
  const vault = state.port.vaultFor(tab.profileId);
  if (!vault) return;
  if (message.action === 'never') {
    await vault.addNever(pending.prompt.origin);
  } else if (pending.existingEntryId) {
    await vault.updatePassword(pending.existingEntryId, pending.password);
  } else {
    const username = (message.username ?? pending.prompt.username).trim();
    await vault.add({ origin: pending.prompt.origin, username, password: pending.password });
  }
}

async function fill(
  tab: ServerTab,
  state: PasswordTabState,
  viewer: ViewerHandle,
  message: Extract<ChromeInput, { type: 'passwordFill' }>,
): Promise<void> {
  const answer = (ok: boolean, reason?: BrowserPasswordFillFailureReason) =>
    viewer.push({ type: 'passwordFillResult', requestId: message.requestId, ok, ...(reason ? { reason } : {}) });
  const { port } = state;
  if (!(await port.availability()).available) return answer(false, 'unavailable');
  if (port.settings().fillRequiresReauth && !port.takeFillTicket(message.fillTicket, tab.tabId)) {
    return answer(false, 'reauth-required');
  }
  const current = state.field?.fieldToken === message.fieldToken ? state.field : null;
  const field = current ?? (state.lastField?.fieldToken === message.fieldToken ? state.lastField : null);
  if (!field) return answer(false, 'field-gone');
  // The page may have navigated between showing the list and the click (Orca).
  if (pageOriginOf(tab) !== field.origin) return answer(false, 'origin-changed');
  if (!current) return answer(false, 'field-gone');
  const vault = port.vaultFor(tab.profileId);
  const matches = vault ? await vault.findForOrigin(field.origin) : null;
  const entry = matches?.ok
    ? [...matches.value.exact, ...matches.value.sameSite].find((item) => item.id === message.entryId)
    : undefined;
  const password = entry && vault ? await vault.getPassword(entry.id) : null;
  if (!entry || !vault || !password?.ok) return answer(false, 'unavailable');
  // Again after the awaits: the password must reach only the origin it was matched for.
  if (pageOriginOf(tab) !== field.origin) return answer(false, 'origin-changed');
  const requestId = randomUUID();
  const result = await new Promise<BrowserPasswordFillResult>((resolve) => {
    state.fills.set(requestId, {
      resolve,
      timer: setTimeout(() => {
        state.fills.delete(requestId);
        resolve({ requestId, ok: false, reason: 'field-gone' });
      }, FILL_REPLY_TIMEOUT_MS),
    });
    void callInWorld(tab, state, FILL_FUNCTION, {
      requestId,
      fieldToken: message.fieldToken,
      username: entry.username || null,
      password: password.value,
    }).catch(() => undefined);
  });
  if (result.ok) await vault.markUsed(entry.id);
  answer(result.ok, result.ok ? undefined : result.reason);
}

export const feature: TabChromeFeature = {
  install,
  onAttach: async (tab, viewer) => {
    const prompt = states.get(tab)?.prompt?.prompt;
    if (prompt && viewer.person) viewer.push({ type: 'passwordSavePrompt', prompt });
  },
  input: (tab, viewer, message) =>
    Effect.promise(async () => {
      if (
        message.type !== 'passwordSaveAnswer' &&
        message.type !== 'passwordFill' &&
        message.type !== 'passwordFieldDismiss'
      ) {
        return false;
      }
      const state = states.get(tab);
      // D-8: password inputs count only from the controlling person; others are dropped.
      if (!state || state.disposed || !viewer.person || tab.control.controller !== viewer.id) return true;
      if (message.type === 'passwordSaveAnswer') await answerSavePrompt(tab, state, message);
      else if (message.type === 'passwordFill') await fill(tab, state, viewer, message);
      else if (state.field?.fieldToken === message.fieldToken) clearField(tab, state);
      return true;
    }),
  dispose: (tab) => {
    const state = states.get(tab);
    if (!state) return;
    state.disposed = true;
    state.tracker.dispose();
    if (state.prompt) clearTimeout(state.prompt.timer);
    state.prompt = null;
    for (const [requestId, pending] of state.fills) {
      clearTimeout(pending.timer);
      pending.resolve({ requestId, ok: false, reason: 'field-gone' });
    }
    state.fills.clear();
    states.delete(tab);
  },
};
