/**
 * The chrome probe's page script (PAN-6039 WI-4, D-4). chrome-probe.ts injects it into every
 * document of a tab in the isolated world `overdeck-chrome`, where page script can neither see
 * nor redefine it. It reports through the `__overdeckChrome` binding as JSON strings (§6.3):
 *
 * - `{k:'hover',url}` when the pointer enters or leaves an http(s) or mailto link;
 * - `{k:'contextmenu',x,y,linkUrl,imageUrl,selectionText,editable}` for a right-click the page
 *   did not `preventDefault`;
 * - `{k:'shortcut',action}` for Ctrl/⌘+F, =, +, − or 0 the page did not handle;
 * - `{k:'copy',text}` for a copy or cut: the data the page set, else the selection, else the
 *   focused field's selected text;
 * - `{k:'media',audible}` when unmuted media starts or stops playing;
 * - PAN-6048 §5.13: on `https://chromewebstore.google.com` only, `{k:'storeInstall',extensionId}`
 *   for a trusted click on a detail page's `Add to Chrome`/`Install` button, which is cancelled
 *   (it installs nothing in headless Chromium, probe P9); Overdeck shows its own install prompt.
 *
 * `defaultPrevented` is read one task after the event, so page listeners added after this
 * script still win. Context-menu, shortcut and clipboard events must be trusted browser input;
 * page-dispatched events never cross into host chrome. Only the top frame reports: an iframe's
 * coordinates are not the page's.
 * Plain ES2020, no imports: it runs as given.
 */
import { BROWSER_CLIPBOARD_MAX_TEXT, BROWSER_CONTEXT_MENU_SELECTION_MAX, BROWSER_URL_MAX_LENGTH } from '@overdeck/contracts';

export const CHROME_PROBE_WORLD = 'overdeck-chrome';
export const CHROME_PROBE_BINDING = '__overdeckChrome';

export const CHROME_PROBE_SCRIPT = `(() => {
  if (window !== window.top || globalThis.__overdeckChromeProbe) return;
  globalThis.__overdeckChromeProbe = true;
  const binding = globalThis[${JSON.stringify(CHROME_PROBE_BINDING)}];
  if (typeof binding !== "function") return;
  const send = (payload) => {
    try {
      binding(JSON.stringify(payload));
    } catch {}
  };
  const URL_MAX = ${BROWSER_URL_MAX_LENGTH};
  const linkUrl = (target) => {
    const link = target instanceof Element ? target.closest("a[href]") : null;
    if (!link) return null;
    const href = link.href;
    return typeof href === "string" && href.length <= URL_MAX && /^(https?|mailto):/i.test(href) ? href : null;
  };

  let hovered = null;
  const hover = (url) => {
    if (url === hovered) return;
    hovered = url;
    send({ k: "hover", url });
  };
  window.addEventListener("mouseover", (event) => hover(linkUrl(event.target)), true);
  window.addEventListener("mouseout", (event) => {
    if (event.relatedTarget === null) hover(null);
  }, true);

  const selectedText = () => {
    const selection = String(globalThis.getSelection?.() ?? "");
    if (selection !== "") return selection;
    const field = document.activeElement;
    if ((field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) && field.selectionStart !== null) {
      return field.value.slice(field.selectionStart, field.selectionEnd ?? field.selectionStart);
    }
    return "";
  };
  const editable = (target) =>
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      (target instanceof HTMLTextAreaElement && !target.readOnly && !target.disabled) ||
      (target instanceof HTMLInputElement && !target.readOnly && !target.disabled &&
        /^(text|search|url|email|tel|password|number|)$/i.test(target.type)));
  const imageUrl = (target) => {
    const image = target instanceof Element ? target.closest("img") : null;
    const src = image ? image.currentSrc || image.src : "";
    return typeof src === "string" && src !== "" && src.length <= URL_MAX ? src : null;
  };

  window.addEventListener("contextmenu", (event) => {
    if (!event.isTrusted) return;
    const payload = {
      k: "contextmenu",
      x: event.clientX,
      y: event.clientY,
      linkUrl: linkUrl(event.target),
      imageUrl: imageUrl(event.target),
      selectionText: selectedText().slice(0, ${BROWSER_CONTEXT_MENU_SELECTION_MAX}),
      editable: editable(event.target),
    };
    setTimeout(() => {
      if (!event.defaultPrevented) send(payload);
    }, 0);
  });

  const SHORTCUTS = {
    KeyF: "find",
    Equal: "zoomIn",
    NumpadAdd: "zoomIn",
    Minus: "zoomOut",
    NumpadSubtract: "zoomOut",
    Digit0: "zoomReset",
    Numpad0: "zoomReset",
  };
  const KEYS = { f: "find", "=": "zoomIn", "+": "zoomIn", "-": "zoomOut", "0": "zoomReset" };
  window.addEventListener("keydown", (event) => {
    if (!event.isTrusted || !(event.ctrlKey || event.metaKey) || event.altKey) return;
    const action = SHORTCUTS[event.code] ?? KEYS[String(event.key).toLowerCase()];
    if (action === undefined) return;
    setTimeout(() => {
      if (!event.defaultPrevented) send({ k: "shortcut", action });
    }, 0);
  });

  const copied = (event) => {
    if (!event.isTrusted) return;
    const data = event.clipboardData ? event.clipboardData.getData("text/plain") : "";
    const text = (data !== "" ? data : selectedText()).slice(0, ${BROWSER_CLIPBOARD_MAX_TEXT});
    if (text !== "") send({ k: "copy", text });
  };
  window.addEventListener("copy", copied);
  window.addEventListener("cut", copied);

  let audible = false;
  const media = () => {
    const now = [...document.querySelectorAll("audio, video")].some(
      (element) => !element.paused && !element.muted && element.volume > 0,
    );
    if (now === audible) return;
    audible = now;
    send({ k: "media", audible });
  };
  for (const type of ["play", "pause", "volumechange", "ended", "emptied"]) document.addEventListener(type, media, true);

  if (location.origin === ${JSON.stringify('https://chromewebstore.google.com')}) {
    const detailId = () => {
      const segments = location.pathname.split("/").filter(Boolean);
      const at = segments.indexOf("detail");
      return at < 0 ? null : segments.slice(at + 1, at + 3).find((segment) => /^[a-p]{32}$/.test(segment)) ?? null;
    };
    window.addEventListener("click", (event) => {
      if (!event.isTrusted) return;
      const button = event.target instanceof Element ? event.target.closest("button") : null;
      if (!button || !/^(add to chrome|install)$/i.test((button.textContent || "").trim())) return;
      const extensionId = detailId();
      if (extensionId === null) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      send({ k: "storeInstall", extensionId });
    }, true);
  }
})()`;
