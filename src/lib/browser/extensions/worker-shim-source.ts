/**
 * The worker shim (PAN-6048 §5.6, D-7 to D-10, D-21, D-22): `overdeck-worker-shim.js`, written into
 * every prepared extension folder and run before the extension's service worker. Plain ES2022 script
 * source, no imports and no bundling: the same text runs through `importScripts` (classic workers) and
 * as a module import, so it is one IIFE that uses `self` only.
 *
 * It must never throw at top level, or the extension's worker dies: every namespace is optional and
 * every patch runs in its own try/catch. It records and reports:
 *
 * - `menus`: `chrome.contextMenus.create/update/remove/removeAll` are recorded, then called through;
 *   `create({ onclick })` callbacks and `contextMenus.onClicked` listeners are captured. The record is
 *   kept in IndexedDB and restored on the next worker start (D-9 turns a relaunch into `startup`, so
 *   `onInstalled`, where extensions create menus, does not run again); restored items are replayed to
 *   the real `create` with errors swallowed, so `update` and `remove` work whether or not Chromium
 *   kept the items itself.
 * - `action`: `chrome.action` setters are called through, then recorded per tab or globally.
 * - Install normalization (D-9): the last loaded version lives in IndexedDB `overdeck-extension-state`
 *   (store `meta`, key `loadedVersion`); each `onInstalled` is delivered as install, update (with
 *   `previousVersion`) or startup (the captured `onStartup` listeners instead).
 * - `chrome.identity.*` rejects at once (D-21); notifications are called through and reported (D-22);
 *   `commands.onCommand` and `notifications.onClicked` listeners are captured for the host to dispatch.
 * - Permission relay (D-10): page shims post `permissionRequest` on the `overdeck-extension-bridge`
 *   BroadcastChannel; the worker reports it and `answerPermission` posts the answer back.
 *
 * Events are change notices: `console.debug("__overdeck_extension_event__" + JSON)` with `type`
 * `menus`, `action`, `notice`, `notification` or `permissionRequest`. The host reads the full state
 * with `worker.evaluate(() => self.__overdeckExtension.snapshot())`, which also covers events sent
 * before it attached.
 */

/** Prefix of every shim event line on the worker console. */
export const OVERDECK_EXTENSION_EVENT_PREFIX = '__overdeck_extension_event__';
/** BroadcastChannel name page shims and the worker shim share (same extension origin only). */
export const OVERDECK_EXTENSION_BRIDGE_CHANNEL = 'overdeck-extension-bridge';
/** IndexedDB database the worker shim keeps its state in. */
export const OVERDECK_EXTENSION_STATE_DB = 'overdeck-extension-state';
/** The text `chrome.identity.*` rejects with (D-21). */
export const OVERDECK_IDENTITY_UNSUPPORTED_MESSAGE = "Overdeck's browser does not support chrome.identity (Google sign-in).";
/** Largest icon data URL the shim records (`BROWSER_EXTENSION_LIMITS.iconDataUrlMaxBytes`). */
const ICON_DATA_URL_MAX_BYTES = 131_072;

const CONSTANTS = [
  `var EVENT_PREFIX = ${JSON.stringify(OVERDECK_EXTENSION_EVENT_PREFIX)};`,
  `var CHANNEL = ${JSON.stringify(OVERDECK_EXTENSION_BRIDGE_CHANNEL)};`,
  `var DB_NAME = ${JSON.stringify(OVERDECK_EXTENSION_STATE_DB)};`,
  `var IDENTITY_MESSAGE = ${JSON.stringify(OVERDECK_IDENTITY_UNSUPPORTED_MESSAGE)};`,
  `var ICON_MAX = ${ICON_DATA_URL_MAX_BYTES};`,
].join('\n');

const BODY = String.raw`
  var STORE = 'meta';
  if (self.__overdeckExtension) return;
  var c = self.chrome;
  var debug = console.debug.bind(console);
  function noop() {}
  function emit(event) {
    try { debug(EVENT_PREFIX + JSON.stringify(event)); } catch (error) { noop(); }
  }
  function report(error) {
    try {
      if (typeof self.reportError === 'function') self.reportError(error);
      else console.error(error);
    } catch (ignored) { noop(); }
  }
  function attempt(patch) {
    try { patch(); } catch (error) { report(error); }
  }
  function strings(value) {
    return Array.isArray(value) ? value.filter(function (entry) { return typeof entry === 'string'; }) : [];
  }

  // ── IndexedDB ──────────────────────────────────────────────────────────
  var opening = null;
  function database() {
    if (!opening) {
      opening = new Promise(function (resolve, reject) {
        var request = self.indexedDB.open(DB_NAME, 1);
        request.onupgradeneeded = function () { request.result.createObjectStore(STORE); };
        request.onsuccess = function () { resolve(request.result); };
        request.onerror = function () { reject(request.error); };
      });
      opening.catch(function () { opening = null; });
    }
    return opening;
  }
  function metaGet(key) {
    return database().then(function (db) {
      return new Promise(function (resolve, reject) {
        var request = db.transaction(STORE, 'readonly').objectStore(STORE).get(key);
        request.onsuccess = function () { resolve(request.result); };
        request.onerror = function () { reject(request.error); };
      });
    });
  }
  function metaPut(key, value) {
    return database().then(function (db) {
      return new Promise(function (resolve, reject) {
        var transaction = db.transaction(STORE, 'readwrite');
        transaction.objectStore(STORE).put(value, key);
        transaction.oncomplete = function () { resolve(); };
        transaction.onerror = function () { reject(transaction.error); };
        transaction.onabort = function () { reject(transaction.error); };
      });
    });
  }

  // ── Captured listeners ─────────────────────────────────────────────────
  var listeners = { menu: [], command: [], notification: [], installed: [], startup: [] };
  function capture(event, list) {
    event.addListener = function (listener) {
      if (typeof listener === 'function' && list.indexOf(listener) < 0) list.push(listener);
    };
    event.removeListener = function (listener) {
      var index = list.indexOf(listener);
      if (index >= 0) list.splice(index, 1);
    };
    event.hasListener = function (listener) { return list.indexOf(listener) >= 0; };
    event.hasListeners = function () { return list.length > 0; };
  }
  function callAll(list, args) {
    list.slice().forEach(function (listener) {
      try {
        var result = listener.apply(null, args);
        if (result && typeof result.then === 'function') result.then(noop, report);
      } catch (error) { report(error); }
    });
  }
  function tabFor(tabId) {
    if (typeof tabId !== 'number' || !c || !c.tabs || typeof c.tabs.get !== 'function') return Promise.resolve(undefined);
    return Promise.resolve(c.tabs.get(tabId)).then(function (tab) { return tab; }, function () { return undefined; });
  }

  // ── Context menus ──────────────────────────────────────────────────────
  var menus = new Map();
  var menuCallbacks = new Map();
  var menusTouched = false;
  var realMenus = null;
  function menuRecord(id, properties, previous) {
    var base = previous || { id: id, title: '', type: 'normal', checked: false, enabled: true, visible: true, contexts: ['page'], documentUrlPatterns: null, targetUrlPatterns: null, parentId: null };
    var next = Object.assign({}, base);
    if (typeof properties.title === 'string') next.title = properties.title;
    if (typeof properties.type === 'string') next.type = properties.type;
    if (typeof properties.checked === 'boolean') next.checked = properties.checked;
    if (typeof properties.enabled === 'boolean') next.enabled = properties.enabled;
    if (typeof properties.visible === 'boolean') next.visible = properties.visible;
    if (Array.isArray(properties.contexts)) next.contexts = strings(properties.contexts);
    else if (typeof properties.contexts === 'string') next.contexts = [properties.contexts];
    if ('documentUrlPatterns' in properties) next.documentUrlPatterns = Array.isArray(properties.documentUrlPatterns) ? strings(properties.documentUrlPatterns) : null;
    if ('targetUrlPatterns' in properties) next.targetUrlPatterns = Array.isArray(properties.targetUrlPatterns) ? strings(properties.targetUrlPatterns) : null;
    if ('parentId' in properties) next.parentId = properties.parentId === undefined || properties.parentId === null ? null : String(properties.parentId);
    return next;
  }
  function menuList() { return Array.from(menus.values()); }
  function menusChanged() {
    menusTouched = true;
    metaPut('menus', menuList()).catch(noop);
    emit({ type: 'menus' });
  }
  function removeMenuTree(id) {
    menus.delete(id);
    menuCallbacks.delete(id);
    menuList().forEach(function (item) { if (item.parentId === id) removeMenuTree(item.id); });
  }
  function withoutOnclick(properties) {
    var copy = Object.assign({}, properties || {});
    var onclick = copy.onclick;
    delete copy.onclick;
    return { properties: copy, onclick: typeof onclick === 'function' ? onclick : null };
  }
  attempt(function () {
    var api = c && c.contextMenus;
    if (!api || typeof api.create !== 'function') return;
    realMenus = { create: api.create, update: api.update, remove: api.remove, removeAll: api.removeAll, api: api };
    api.create = function (properties, callback) {
      var split = withoutOnclick(properties);
      var id = realMenus.create.call(api, split.properties, callback);
      var key = String(split.properties.id !== undefined ? split.properties.id : id);
      if (split.onclick) menuCallbacks.set(key, split.onclick);
      menus.set(key, menuRecord(key, split.properties, null));
      menusChanged();
      return id;
    };
    if (typeof realMenus.update === 'function') {
      api.update = function (id, properties, callback) {
        var split = withoutOnclick(properties);
        var result = realMenus.update.call(api, id, split.properties, callback);
        var key = String(id);
        if (split.onclick) menuCallbacks.set(key, split.onclick);
        if (menus.has(key)) menus.set(key, menuRecord(key, split.properties, menus.get(key)));
        menusChanged();
        return result;
      };
    }
    if (typeof realMenus.remove === 'function') {
      api.remove = function (id, callback) {
        var result = realMenus.remove.call(api, id, callback);
        removeMenuTree(String(id));
        menusChanged();
        return result;
      };
    }
    if (typeof realMenus.removeAll === 'function') {
      api.removeAll = function (callback) {
        var result = realMenus.removeAll.call(api, callback);
        menus.clear();
        menuCallbacks.clear();
        menusChanged();
        return result;
      };
    }
    if (api.onClicked) capture(api.onClicked, listeners.menu);
  });
  function swallowLastError() { try { void (c && c.runtime && c.runtime.lastError); } catch (ignored) { noop(); } }
  function restoreMenus() {
    metaGet('menus').then(function (items) {
      if (menusTouched || !Array.isArray(items)) return;
      items.forEach(function (item) {
        if (!item || typeof item.id !== 'string') return;
        menus.set(item.id, item);
        if (!realMenus) return;
        try {
          var properties = { id: item.id, title: item.title, type: item.type, checked: item.checked, enabled: item.enabled, visible: item.visible, contexts: item.contexts };
          if (item.parentId !== null) properties.parentId = item.parentId;
          if (item.documentUrlPatterns) properties.documentUrlPatterns = item.documentUrlPatterns;
          if (item.targetUrlPatterns) properties.targetUrlPatterns = item.targetUrlPatterns;
          if (item.type === 'separator') delete properties.title;
          realMenus.create.call(realMenus.api, properties, swallowLastError);
        } catch (ignored) { noop(); }
      });
      emit({ type: 'menus' });
    }, noop);
  }

  // ── Action ─────────────────────────────────────────────────────────────
  var action = { global: {}, tabs: {} };
  function actionTarget(details) {
    if (details && typeof details.tabId === 'number') {
      var key = String(details.tabId);
      if (!action.tabs[key]) action.tabs[key] = {};
      return action.tabs[key];
    }
    return action.global;
  }
  function setAction(details, field, value) {
    actionTarget(details)[field] = value;
    emit({ type: 'action' });
  }
  function colorString(color) {
    if (typeof color === 'string') return color;
    if (Array.isArray(color) && color.length >= 3) {
      var alpha = color.length > 3 ? Number(color[3]) / 255 : 1;
      return 'rgba(' + Number(color[0]) + ', ' + Number(color[1]) + ', ' + Number(color[2]) + ', ' + alpha + ')';
    }
    return null;
  }
  function largest(map) {
    var best = null;
    var bestSize = -1;
    Object.keys(map || {}).forEach(function (size) {
      var value = Number.parseInt(size, 10) || 0;
      if (value > bestSize) { bestSize = value; best = map[size]; }
    });
    return best;
  }
  function iconPath(path) {
    var chosen = typeof path === 'string' ? path : largest(path);
    return typeof chosen === 'string' ? chosen.replace(/^\/+/, '') : null;
  }
  function imageDataUrl(imageData) {
    var image = imageData && typeof imageData.width === 'number' && imageData.data ? imageData : largest(imageData);
    if (!image || typeof self.OffscreenCanvas !== 'function') return Promise.resolve(null);
    var canvas = new self.OffscreenCanvas(image.width, image.height);
    canvas.getContext('2d').putImageData(image, 0, 0);
    return canvas.convertToBlob({ type: 'image/png' }).then(function (blob) { return blob.arrayBuffer(); }).then(function (buffer) {
      var bytes = new Uint8Array(buffer);
      var text = '';
      for (var offset = 0; offset < bytes.length; offset += 32768) {
        text += String.fromCharCode.apply(null, Array.from(bytes.subarray(offset, offset + 32768)));
      }
      var url = 'data:image/png;base64,' + btoa(text);
      return url.length > ICON_MAX ? null : url;
    });
  }
  attempt(function () {
    var api = c && c.action;
    if (!api) return;
    var fields = { setBadgeText: ['badgeText', 'text'], setTitle: ['title', 'title'], setPopup: ['popup', 'popup'], setBadgeBackgroundColor: ['badgeColor', 'color'] };
    Object.keys(fields).forEach(function (name) {
      var original = api[name];
      if (typeof original !== 'function') return;
      api[name] = function (details) {
        var result = original.apply(api, arguments);
        var field = fields[name];
        var value = details ? details[field[1]] : undefined;
        setAction(details, field[0], name === 'setBadgeBackgroundColor' ? colorString(value) : value === undefined ? null : value);
        return result;
      };
    });
    ['enable', 'disable'].forEach(function (name) {
      var original = api[name];
      if (typeof original !== 'function') return;
      api[name] = function (tabId) {
        var result = original.apply(api, arguments);
        setAction(typeof tabId === 'number' ? { tabId: tabId } : null, 'enabled', name === 'enable');
        return result;
      };
    });
    var setIcon = api.setIcon;
    if (typeof setIcon === 'function') {
      api.setIcon = function (details) {
        var result = setIcon.apply(api, arguments);
        if (details && details.path !== undefined) setAction(details, 'icon', iconPath(details.path));
        else if (details && details.imageData !== undefined) {
          imageDataUrl(details.imageData).then(function (url) { if (url) setAction(details, 'icon', url); }, noop);
        }
        return result;
      };
    }
  });

  // ── Install normalization ──────────────────────────────────────────────
  function classify(details) {
    var reason = details && details.reason;
    if (reason !== 'install' && reason !== 'update') return Promise.resolve({ startup: false, details: details });
    var version = c.runtime.getManifest().version;
    return metaGet('loadedVersion').then(function (stored) {
      var result = typeof stored !== 'string'
        ? { startup: false, details: { reason: 'install' } }
        : stored === version
          ? { startup: true, details: null }
          : { startup: false, details: { reason: 'update', previousVersion: stored } };
      return metaPut('loadedVersion', version).then(function () { return result; }, function () { return result; });
    }, function () { return { startup: false, details: details }; });
  }
  attempt(function () {
    var runtime = c && c.runtime;
    if (!runtime || !runtime.onInstalled) return;
    var installed = runtime.onInstalled;
    var realAdd = installed.addListener;
    capture(installed, listeners.installed);
    if (runtime.onStartup) capture(runtime.onStartup, listeners.startup);
    realAdd.call(installed, function (details) {
      classify(details).then(function (result) {
        if (result.startup) callAll(listeners.startup, []);
        else callAll(listeners.installed, [result.details]);
      }, report);
    });
  });

  // ── Identity (D-21) ────────────────────────────────────────────────────
  attempt(function () {
    var api = c && c.identity;
    if (!api) return;
    ['getAuthToken', 'launchWebAuthFlow', 'getProfileUserInfo', 'getAccounts', 'removeCachedAuthToken', 'clearAllCachedAuthTokens'].forEach(function (name) {
      if (typeof api[name] !== 'function') return;
      api[name] = function () {
        emit({ type: 'notice', text: IDENTITY_MESSAGE });
        var callback = arguments[arguments.length - 1];
        if (typeof callback === 'function') {
          setTimeout(function () { try { callback(undefined); } catch (error) { report(error); } }, 0);
          return undefined;
        }
        return Promise.reject(new Error(IDENTITY_MESSAGE));
      };
    });
  });

  // ── Notifications (D-22) and commands (D-23) ───────────────────────────
  function text(value) { return typeof value === 'string' ? value : ''; }
  attempt(function () {
    var api = c && c.notifications;
    if (!api) return;
    var create = api.create;
    if (typeof create === 'function') {
      api.create = function () {
        var args = Array.prototype.slice.call(arguments);
        var callback = typeof args[args.length - 1] === 'function' ? args.pop() : null;
        var hasId = typeof args[0] === 'string' || args.length > 1;
        var options = (hasId ? args[1] : args[0]) || {};
        var settled = Promise.resolve(create.apply(api, args)).then(function (createdId) {
          var notificationId = typeof createdId === 'string' ? createdId : text(args[0]);
          emit({ type: 'notification', notificationId: notificationId, title: text(options.title), message: text(options.message) });
          if (callback) callback(notificationId);
          return notificationId;
        }, function (error) {
          if (callback) { callback(undefined); return undefined; }
          throw error;
        });
        return callback ? undefined : settled;
      };
    }
    var update = api.update;
    if (typeof update === 'function') {
      api.update = function (notificationId, options) {
        var args = Array.prototype.slice.call(arguments);
        var callback = typeof args[args.length - 1] === 'function' ? args.pop() : null;
        var settled = Promise.resolve(update.apply(api, args)).then(function (wasUpdated) {
          if (wasUpdated !== false) emit({ type: 'notification', notificationId: String(notificationId), title: text(options && options.title), message: text(options && options.message) });
          if (callback) callback(wasUpdated);
          return wasUpdated;
        });
        return callback ? undefined : settled;
      };
    }
    var clear = api.clear;
    if (typeof clear === 'function') {
      api.clear = function (notificationId) {
        var args = Array.prototype.slice.call(arguments);
        var callback = typeof args[args.length - 1] === 'function' ? args.pop() : null;
        var settled = Promise.resolve(clear.apply(api, args)).then(function (wasCleared) {
          emit({ type: 'notification', notificationId: String(notificationId), cleared: true });
          if (callback) callback(wasCleared);
          return wasCleared;
        });
        return callback ? undefined : settled;
      };
    }
    if (api.onClicked) capture(api.onClicked, listeners.notification);
  });
  attempt(function () {
    var commands = c && c.commands;
    if (commands && commands.onCommand) capture(commands.onCommand, listeners.command);
  });

  // ── Permission relay (D-10) ────────────────────────────────────────────
  var channel = null;
  attempt(function () {
    if (typeof self.BroadcastChannel !== 'function') return;
    channel = new self.BroadcastChannel(CHANNEL);
    channel.onmessage = function (event) {
      var data = event && event.data;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'permissionRequest' && typeof data.requestId === 'string') {
        emit({ type: 'permissionRequest', requestId: data.requestId, permissions: strings(data.permissions), origins: strings(data.origins) });
      } else if (data.type === 'notice' && typeof data.text === 'string') {
        emit({ type: 'notice', text: data.text });
      }
    };
  });

  // ── Host entry points ──────────────────────────────────────────────────
  function dispatchMenu(info, tabId) {
    return tabFor(tabId).then(function (tab) {
      var key = String(info && info.menuItemId);
      var item = menus.get(key);
      var details = Object.assign({}, info);
      if (item && item.type === 'checkbox') {
        details.wasChecked = item.checked;
        details.checked = !item.checked;
        item.checked = !item.checked;
      } else if (item && item.type === 'radio') {
        details.wasChecked = item.checked;
        details.checked = true;
        menuList().forEach(function (other) { if (other.type === 'radio' && other.parentId === item.parentId) other.checked = other.id === key; });
      }
      if (item && (item.type === 'checkbox' || item.type === 'radio')) {
        try { if (realMenus && typeof realMenus.update === 'function') realMenus.update.call(realMenus.api, key, { checked: item.checked }, swallowLastError); } catch (ignored) { noop(); }
        menusChanged();
      }
      var callback = menuCallbacks.get(key);
      if (callback) callAll([callback], [details, tab]);
      callAll(listeners.menu, [details, tab]);
    });
  }
  function dispatchCommand(command, tabId) {
    return tabFor(tabId).then(function (tab) { callAll(listeners.command, [command, tab]); });
  }
  function dispatchNotificationClick(notificationId) {
    callAll(listeners.notification, [notificationId]);
  }
  function answerPermission(requestId, allow) {
    if (channel) channel.postMessage({ type: 'permissionAnswer', requestId: requestId, granted: allow === true });
  }
  function snapshot() {
    return JSON.parse(JSON.stringify({ menus: menuList(), action: action }));
  }
  Object.defineProperty(self, '__overdeckExtension', {
    value: Object.freeze({ menus: menus, action: action, snapshot: snapshot, dispatchMenu: dispatchMenu, dispatchCommand: dispatchCommand, dispatchNotificationClick: dispatchNotificationClick, answerPermission: answerPermission }),
    enumerable: false,
    configurable: false,
    writable: false,
  });
  attempt(restoreMenus);
`;

/** The worker shim's source text. */
export const WORKER_SHIM_SOURCE = `// Written by Overdeck: chrome.* additions for its browser (PAN-6048).\n(function () {\n${CONSTANTS}\n${BODY}\n})();\n`;
