// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/preload/browser/passkeys/browser-passkey-request-watch.ts @ 4fca6c96e54d443511c4e71eb85c4fb7f1fe2ff7
//
// PAN-6046 (PRD WI-22, D-12, D-13, §5.8): Orca's watch as a page-world source string (the pattern of
// `permission-shim.ts`), added to every document of the tab with `Page.addScriptToEvaluateOnNewDocument`.
// Adaptations: it reports through a per-process CDP binding as JSON `{ pending, held }` (Orca:
// IPC `pending` only), so the host can mark a held request; `mayAskSystem()` reads a per-process
// policy global the host sets while an agent leads the tab (D-13) and bakes into the script for new
// documents; the canceller is a per-process global taking `heldOnly`, so the end of an agent's lead
// cancels only the requests it held. Orca's capability patch (no hybrid, conditional UI or platform
// passkeys) runs unless the server is Windows, where Chromium hands passkeys to Windows Hello.
//
// Orca: the page's calls report when the document starts and stops waiting on a passkey; a request
// the host will not hand to the OS waits unsent until cancelled; a cancel rejects with
// `NotAllowedError`, the page's own "user cancelled" path, so it offers another way to sign in.
import { randomBytes } from 'node:crypto';

const NAME_SUFFIX = randomBytes(6).toString('hex');
/** Per host process, so a page cannot guess the names of another Overdeck. */
export const PASSKEY_BINDING = `__overdeck_passkey_${NAME_SUFFIX}`;
export const PASSKEY_CANCEL = `__overdeck_passkey_cancel_${NAME_SUFFIX}`;
export const PASSKEY_POLICY = `__overdeck_passkey_hold_${NAME_SUFFIX}`;

/** The page-world script. `hold`: requests wait unsent (an agent leads the tab). It must not need a secure context. */
export function passkeyWatchSource(options: {
  readonly hold: boolean;
  readonly supportsSystemPasskeys: boolean;
}): string {
  const binding = JSON.stringify(PASSKEY_BINDING);
  const cancel = JSON.stringify(PASSKEY_CANCEL);
  const policy = JSON.stringify(PASSKEY_POLICY);
  return `(() => {
  const binding = globalThis[${binding}];
  if (typeof binding !== 'function' || Object.prototype.hasOwnProperty.call(globalThis, ${cancel})) return;
  if (!Object.prototype.hasOwnProperty.call(globalThis, ${policy})) {
    Object.defineProperty(globalThis, ${policy}, { value: ${options.hold ? 'true' : 'false'}, writable: true, configurable: true });
  }
  const mayAskSystem = () => globalThis[${policy}] !== true;
  if (!${options.supportsSystemPasskeys ? 'true' : 'false'} && typeof PublicKeyCredential !== 'undefined') {
    const pkc = PublicKeyCredential;
    if (typeof pkc.isConditionalMediationAvailable === 'function') {
      pkc.isConditionalMediationAvailable = () => Promise.resolve(false);
    }
    if (typeof pkc.getClientCapabilities === 'function') {
      const originalCapabilities = pkc.getClientCapabilities;
      pkc.getClientCapabilities = async function () {
        const capabilities = await originalCapabilities.call(pkc);
        return Object.assign({}, capabilities, {
          hybridTransport: false,
          conditionalGet: false,
          conditionalCreate: false,
          immediateGet: false,
          passkeyPlatformAuthenticator: Boolean(capabilities.userVerifyingPlatformAuthenticator),
        });
      };
    }
  }
  if (typeof CredentialsContainer === 'undefined') return;
  const pending = new Set();
  const held = new Set();
  let reported = 'false:false';
  const report = () => {
    const state = (pending.size > 0) + ':' + (held.size > 0);
    if (state === reported) return;
    reported = state;
    binding(JSON.stringify({ pending: pending.size > 0, held: held.size > 0 }));
  };
  const cancelled = () => new DOMException('The passkey request was cancelled.', 'NotAllowedError');
  const watch = (original) => function (options) {
    if (!options || !options.publicKey || options.mediation === 'conditional') {
      return original.call(this, options);
    }
    const controller = new AbortController();
    let request;
    try {
      const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
      const withSignal = new Proxy(options, { get: (target, key) => (key === 'signal' ? signal : Reflect.get(target, key)) });
      if (mayAskSystem()) {
        for (const stale of held) stale.abort(cancelled());
        request = original.call(this, withSignal);
      } else {
        held.add(controller);
        request = new Promise((_resolve, reject) => {
          if (signal.aborted) {
            reject(signal.reason);
            return;
          }
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
    } catch (error) {
      return Promise.reject(error);
    }
    pending.add(controller);
    report();
    const settle = () => {
      held.delete(controller);
      pending.delete(controller);
      report();
    };
    return request.finally(settle);
  };
  const credentials = CredentialsContainer.prototype;
  credentials.get = watch(credentials.get);
  credentials.create = watch(credentials.create);
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', (event) => {
      if (!event.isTrusted || pending.size === 0) return;
      const controllers = [...pending];
      pending.clear();
      held.clear();
      report();
      for (const controller of controllers) controller.abort(cancelled());
    }, true);
  }
  Object.defineProperty(globalThis, ${cancel}, {
    value: (heldOnly) => {
      for (const controller of [...(heldOnly ? held : pending)]) controller.abort(cancelled());
    },
  });
})();`;
}
