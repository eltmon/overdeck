/**
 * The one error type of the browser-extension modules (PAN-6048): a failure code from
 * `BrowserExtensionFailure` and the approved text for it, so routes, the CLI and Settings show the
 * same words.
 */
import { browserExtensionFailureCopy, type BrowserExtensionFailure } from '@overdeck/contracts';

export class BrowserExtensionError extends Error {
  readonly code: BrowserExtensionFailure;

  constructor(code: BrowserExtensionFailure, detail?: string) {
    super(browserExtensionFailureCopy(code, detail));
    this.name = 'BrowserExtensionError';
    this.code = code;
  }
}
