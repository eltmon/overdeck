/**
 * The browser host's typed errors (PAN-6037, moved out of server-browser.ts by PAN-6044 to keep
 * that file under its size cap). server-browser.ts re-exports every one.
 */
import { BrowserTabSnapshot as BrowserTabSnapshotSchema } from '@overdeck/contracts';
import { Schema } from 'effect';

import { BrowserEngineError, type BrowserEngineFailure } from './engine.js';
import { BrowserInvalidUrlError, BrowserTabNotFoundError } from './tab-manager.js';

export class BrowserOwnerNotFoundError extends Schema.TaggedErrorClass<BrowserOwnerNotFoundError>()(
  'BrowserOwnerNotFoundError',
  { kind: Schema.String, ref: Schema.String, reason: Schema.Literals(['missing', 'invalid']) },
) {
  override get message() {
    return this.reason === 'invalid'
      ? `"${this.ref}" is not an issue id.`
      : `No ${this.kind} named "${this.ref}" exists.`;
  }
}

export class BrowserTabLimitError extends Schema.TaggedErrorClass<BrowserTabLimitError>()('BrowserTabLimitError', {
  maxTabs: Schema.Number,
}) {
  override get message() {
    return `Too many browser tabs are open (browser.max_tabs is ${this.maxTabs}), and no tab of finished work can make room. Close one first: in a browser pane, ⋯ → Open tabs… lists them all.`;
  }
}

export class BrowserUnavailableError extends Schema.TaggedErrorClass<BrowserUnavailableError>()(
  'BrowserUnavailableError',
  {
    reason: Schema.String,
    detail: Schema.String,
    fixCommand: Schema.NullOr(Schema.String),
    libraries: Schema.optional(Schema.Array(Schema.String)),
  },
) {
  override get message() {
    return this.detail;
  }

  static fromFailure(failure: BrowserEngineFailure): BrowserUnavailableError {
    return new BrowserUnavailableError({
      reason: failure.reason,
      detail: failure.message,
      fixCommand: failure.fixCommand,
      ...(failure.libraries === undefined ? {} : { libraries: [...failure.libraries] }),
    });
  }
}

/** PAN-6044: an explicit profile id that does not exist (route → 404 `profile_not_found`). */
export class BrowserProfileNotFoundError extends Schema.TaggedErrorClass<BrowserProfileNotFoundError>()(
  'BrowserProfileNotFoundError',
  { profileId: Schema.String },
) {
  override get message() {
    return `No browser profile with id "${this.profileId}" exists.`;
  }
}

export class BrowserNoHistoryError extends Schema.TaggedErrorClass<BrowserNoHistoryError>()('BrowserNoHistoryError', {
  tabId: Schema.String,
  delta: Schema.Number,
}) {
  override get message() {
    return `The tab has no ${this.delta < 0 ? 'back' : 'forward'} history.`;
  }
}

export class BrowserOperationError extends Schema.TaggedErrorClass<BrowserOperationError>()('BrowserOperationError', {
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

/** PAN-6044: no permission request with that id waits on the tab (route → 409). */
export class BrowserRequestNotPendingError extends Schema.TaggedErrorClass<BrowserRequestNotPendingError>()(
  'BrowserRequestNotPendingError',
  { tabId: Schema.String, requestId: Schema.String },
) {
  override get message() {
    return 'That permission request is no longer waiting for an answer.';
  }
}

/**
 * `attachViewer` refused (PAN-6038, FR-12): the tab stopped (`Crashed`, or `Unavailable` after an
 * engine loss) and waits for a manual load. Attaching must not relaunch it, or a page that always
 * crashes would relaunch on every reconnect and its notice could never show.
 */
export class BrowserTabNotLiveError extends Schema.TaggedErrorClass<BrowserTabNotLiveError>()('BrowserTabNotLiveError', {
  snapshot: BrowserTabSnapshotSchema,
}) {
  override get message() {
    return 'The browser tab stopped; load it again to view it.';
  }
}

/**
 * PAN-6044: trusting a certificate is not available yet (operator decision 2026-12-05; see
 * certificate-trust.ts). Route → 409 `certificate_trust_unavailable`.
 */
export class BrowserCertificateTrustUnavailableError extends Schema.TaggedErrorClass<BrowserCertificateTrustUnavailableError>()(
  'BrowserCertificateTrustUnavailableError',
  { tabId: Schema.String },
) {
  override get message() {
    return 'Overdeck cannot trust a certificate yet: it cannot check the exact certificate the browser received.';
  }
}

/**
 * PAN-6047 (D-4, D-12, D-26): an execution host the tab cannot use. Routes:
 * `machine_not_found` 404, `machine_access_insufficient` 409, `execution_host_unsupported` 400,
 * `same_partition` 400 (a reopen that changes neither profile nor host), `execution_host_gone` 409
 * (the tab browsed through a machine that is no longer linked, §5.8).
 */
export class BrowserExecutionHostError extends Schema.TaggedErrorClass<BrowserExecutionHostError>()('BrowserExecutionHostError', {
  reason: Schema.Literals(['machine_not_found', 'machine_access_insufficient', 'execution_host_unsupported', 'same_partition', 'execution_host_gone']),
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

/**
 * PAN-6050 FR-6: a render-mode switch the host cannot make: the tab already renders that way
 * (`same_render`, 400) or no desktop app is attached to render it natively (`desktop_unavailable`, 409).
 */
export class BrowserRenderError extends Schema.TaggedErrorClass<BrowserRenderError>()('BrowserRenderError', {
  reason: Schema.Literals(['same_render', 'desktop_unavailable']),
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

export const EXECUTION_HOST_GONE_MESSAGE = 'This tab browsed through a machine that is no longer linked. Open it on this machine instead.';

export type ServerBrowserError =
  | BrowserTabNotFoundError
  | BrowserInvalidUrlError
  | BrowserOwnerNotFoundError
  | BrowserTabLimitError
  | BrowserUnavailableError
  | BrowserNoHistoryError
  | BrowserProfileNotFoundError
  | BrowserRequestNotPendingError
  | BrowserCertificateTrustUnavailableError
  | BrowserExecutionHostError
  | BrowserRenderError
  | BrowserOperationError;

export const isServerBrowserError = (cause: unknown): cause is ServerBrowserError =>
  cause instanceof BrowserTabNotFoundError ||
  cause instanceof BrowserInvalidUrlError ||
  cause instanceof BrowserOwnerNotFoundError ||
  cause instanceof BrowserTabLimitError ||
  cause instanceof BrowserUnavailableError ||
  cause instanceof BrowserNoHistoryError ||
  cause instanceof BrowserProfileNotFoundError ||
  cause instanceof BrowserRequestNotPendingError ||
  cause instanceof BrowserCertificateTrustUnavailableError ||
  cause instanceof BrowserExecutionHostError ||
  cause instanceof BrowserRenderError ||
  cause instanceof BrowserOperationError;

export const toServerBrowserError = (cause: unknown): ServerBrowserError => {
  if (isServerBrowserError(cause)) return cause;
  if (cause instanceof BrowserEngineError) return BrowserUnavailableError.fromFailure(cause.failure);
  return new BrowserOperationError({ detail: cause instanceof Error ? cause.message : String(cause) });
};
