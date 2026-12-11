/**
 * The page shim (PAN-6048 §5.6, D-10, D-21): `overdeck-page-shim.js`, the first `<script>` of every
 * HTML page in a prepared extension folder. Plain ES2022 script source in one IIFE.
 *
 * - `chrome.permissions.request` never settles in headless Chromium (probe P10). When
 *   `chrome.permissions.contains` is already true the real method runs; otherwise the shim posts a
 *   `permissionRequest` on the `overdeck-extension-bridge` BroadcastChannel and resolves with the
 *   worker's `permissionAnswer` (`granted`), or `false` when no answer comes within 120 s.
 * - `chrome.identity.*` rejects at once with the D-21 text and posts a `notice` the worker reports.
 *
 * It does nothing where `chrome.permissions` is absent (sandboxed pages) and never throws at load.
 */
import {
  OVERDECK_EXTENSION_BRIDGE_CHANNEL,
  OVERDECK_IDENTITY_UNSUPPORTED_MESSAGE,
} from './worker-shim-source.js';

/** How long a page waits for a person to answer a permission prompt. */
export const PAGE_SHIM_PERMISSION_TIMEOUT_MS = 120_000;

const CONSTANTS = [
  `var CHANNEL = ${JSON.stringify(OVERDECK_EXTENSION_BRIDGE_CHANNEL)};`,
  `var IDENTITY_MESSAGE = ${JSON.stringify(OVERDECK_IDENTITY_UNSUPPORTED_MESSAGE)};`,
  `var TIMEOUT_MS = ${PAGE_SHIM_PERMISSION_TIMEOUT_MS};`,
].join('\n');

const BODY = String.raw`
  var c = self.chrome;
  if (!c || self.__overdeckPageShim) return;
  try { Object.defineProperty(self, '__overdeckPageShim', { value: true, enumerable: false }); } catch (ignored) { return; }
  var channel = null;
  try { if (typeof self.BroadcastChannel === 'function') channel = new self.BroadcastChannel(CHANNEL); } catch (ignored) { channel = null; }
  var pending = new Map();
  function strings(value) {
    return Array.isArray(value) ? value.filter(function (entry) { return typeof entry === 'string'; }) : [];
  }
  function newRequestId() {
    if (self.crypto && typeof self.crypto.randomUUID === 'function') return self.crypto.randomUUID();
    return String(Date.now()) + '-' + String(Math.random()).slice(2);
  }
  if (channel) {
    channel.onmessage = function (event) {
      var data = event && event.data;
      if (!data || data.type !== 'permissionAnswer' || !pending.has(data.requestId)) return;
      var waiting = pending.get(data.requestId);
      pending.delete(data.requestId);
      clearTimeout(waiting.timer);
      waiting.resolve(data.granted === true);
    };
  }
  function ask(permissions) {
    return new Promise(function (resolve) {
      var requestId = newRequestId();
      var timer = setTimeout(function () {
        pending.delete(requestId);
        resolve(false);
      }, TIMEOUT_MS);
      pending.set(requestId, { resolve: resolve, timer: timer });
      channel.postMessage({
        type: 'permissionRequest',
        requestId: requestId,
        permissions: strings(permissions && permissions.permissions),
        origins: strings(permissions && permissions.origins),
      });
    });
  }
  try {
    var api = c.permissions;
    if (api && channel && typeof api.request === 'function' && typeof api.contains === 'function') {
      var request = api.request;
      var contains = api.contains;
      api.request = function (permissions, callback) {
        var settled = Promise.resolve()
          .then(function () { return contains.call(api, permissions); })
          .then(function (granted) {
            return granted ? request.call(api, permissions) : ask(permissions);
          }, function () {
            return request.call(api, permissions);
          });
        if (typeof callback === 'function') {
          settled.then(function (granted) { callback(granted); }, function () { callback(false); });
          return undefined;
        }
        return settled;
      };
    }
  } catch (ignored) { /* keep the page working without the relay */ }
  try {
    var identity = c.identity;
    if (identity) {
      ['getAuthToken', 'launchWebAuthFlow', 'getProfileUserInfo', 'getAccounts', 'removeCachedAuthToken', 'clearAllCachedAuthTokens'].forEach(function (name) {
        if (typeof identity[name] !== 'function') return;
        identity[name] = function () {
          if (channel) channel.postMessage({ type: 'notice', text: IDENTITY_MESSAGE });
          var callback = arguments[arguments.length - 1];
          if (typeof callback === 'function') {
            setTimeout(function () { callback(undefined); }, 0);
            return undefined;
          }
          return Promise.reject(new Error(IDENTITY_MESSAGE));
        };
      });
    }
  } catch (ignored) { /* identity stays as Chromium made it */ }
`;

/** The page shim's source text. */
export const PAGE_SHIM_SOURCE = `// Written by Overdeck: chrome.* additions for its browser (PAN-6048).\n(function () {\n${CONSTANTS}\n${BODY}\n})();\n`;
