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
    return `Too many browser tabs are open (browser.max_tabs is ${this.maxTabs}). Close one first.`;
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

/** PAN-6044: the tab's certificate failure cannot be trusted (route → 409 `certificate_not_trustable`). */
export class BrowserCertificateNotTrustableError extends Schema.TaggedErrorClass<BrowserCertificateNotTrustableError>()(
  'BrowserCertificateNotTrustableError',
  { tabId: Schema.String },
) {
  override get message() {
    return 'This tab has no certificate failure Overdeck can trust.';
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

/** PAN-6044: the tab's certificate failure is not the one the trust request names (route → 409 `certificate_changed`). */
export class BrowserCertificateChangedError extends Schema.TaggedErrorClass<BrowserCertificateChangedError>()(
  'BrowserCertificateChangedError',
  { tabId: Schema.String },
) {
  override get message() {
    return 'The certificate this tab failed on is not the one you were shown. Look at the new details before trusting it.';
  }
}

export type ServerBrowserError =
  | BrowserTabNotFoundError
  | BrowserInvalidUrlError
  | BrowserOwnerNotFoundError
  | BrowserTabLimitError
  | BrowserUnavailableError
  | BrowserNoHistoryError
  | BrowserProfileNotFoundError
  | BrowserRequestNotPendingError
  | BrowserCertificateNotTrustableError
  | BrowserCertificateChangedError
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
  cause instanceof BrowserCertificateNotTrustableError ||
  cause instanceof BrowserCertificateChangedError ||
  cause instanceof BrowserOperationError;

export const toServerBrowserError = (cause: unknown): ServerBrowserError => {
  if (isServerBrowserError(cause)) return cause;
  if (cause instanceof BrowserEngineError) return BrowserUnavailableError.fromFailure(cause.failure);
  return new BrowserOperationError({ detail: cause instanceof Error ? cause.message : String(cause) });
};
