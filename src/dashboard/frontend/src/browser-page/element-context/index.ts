// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/main/browser/element-grab/grab-guest-foundation-script.ts @ 7ea5734d99f
// upstream: src/shared/browser/element-grab/browser-composed-tree-script.ts @ 7ea5734d99f
// upstream: src/main/browser/element-grab/grab-guest-content-script.ts @ 7ea5734d99f
// upstream: src/main/browser/element-grab/grab-guest-element-context-script.ts @ 7ea5734d99f
// upstream: src/main/browser/element-grab/grab-guest-react-script.ts @ 7ea5734d99f
//
// PAN-6040 (browser P4, WI-8): what Design Mode captures about one element
// in the overlay's isolated world (FR-7). Orca ships this as string scripts
// joined at runtime; here it is TypeScript with the same function names,
// bundled by scripts/build-browser-page-scripts.mjs into
// src/lib/browser/design/element-context.generated.ts, whose source evaluates
// to `elementContext`. The host calls it with
// `__overdeckDesignOverlay.elementFor(id)` and re-clamps the result on the
// server (grab-payload.ts). Adaptations: the React fiber walk
// (`getReactMetadata`) cannot see page-world expandos from an isolated
// world, so it lives in the page-world script and `reactComponents` /
// `sourceFile` are null here; `isElementFixed` is kept from the React part;
// the HTML snippet also drops password and hidden input values and redacts
// secret-looking attribute values, which `outerHTML` would otherwise carry.
import type {
  BrowserGrabAccessibility,
  BrowserGrabComputedStyles,
  BrowserGrabPage,
  BrowserGrabTarget,
} from '@overdeck/contracts';

/** The raw capture; the server re-validates every field. */
export interface RawElementContext {
  readonly page: BrowserGrabPage;
  readonly target: BrowserGrabTarget;
  readonly nearbyText: string[];
  readonly ancestorPath: string[];
}

const BUDGET = {
  textSnippetMaxLength: 200,
  nearbyTextEntryMaxLength: 200,
  nearbyTextMaxEntries: 10,
  htmlSnippetMaxLength: 4096,
  ancestorPathMaxEntries: 10,
  nearbyElementsMaxEntries: 6,
  nearbyElementMaxLength: 160,
  selectorMaxLength: 700,
  pathMaxLength: 900,
  cssClassesMaxLength: 500,
  selectedTextMaxLength: 500,
  sourceFileMaxLength: 500,
  reactComponentsMaxLength: 500,
};
const TEXT_NODE_SCAN_LIMIT = 80;
const NEARBY_ELEMENT_SCAN_LIMIT = 80;

const SAFE_ATTRS = new Set([
  'id', 'class', 'name', 'type', 'role', 'href', 'src', 'alt',
  'title', 'placeholder', 'for', 'action', 'method',
]);

const SECRET_PATTERNS = [
  'access_token', 'auth_token', 'api_key', 'apikey', 'client_secret',
  'oauth_state', 'x-amz-', 'session_id', 'sessionid', 'csrf',
  'secret', 'password', 'passwd',
];

const SAFE_URL_PROTOCOLS = new Set(['http:', 'https:', 'file:']);

const STYLE_PROPS: ReadonlyArray<keyof BrowserGrabComputedStyles> = [
  'display', 'position', 'width', 'height', 'margin', 'padding',
  'color', 'backgroundColor', 'border', 'borderRadius', 'fontFamily',
  'fontSize', 'fontWeight', 'lineHeight', 'textAlign', 'zIndex',
];

// ── Foundation ───────────────────────────────────────────────────────────

function clampStr(s: unknown, max: number): string {
  if (!s || typeof s !== 'string') return '';
  if (s.length <= max) return s;
  return s.slice(0, max) + ' (truncated)';
}

function containsSecret(value: string | null | undefined): boolean {
  if (!value) return false;
  const lower = value.toLowerCase();
  for (let i = 0; i < SECRET_PATTERNS.length; i++) {
    if (lower.indexOf(SECRET_PATTERNS[i]!) !== -1) return true;
  }
  return false;
}

function sanitizeUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.protocol === 'about:') {
      return u.toString() === 'about:blank' ? 'about:blank' : '';
    }
    if (!SAFE_URL_PROTOCOLS.has(u.protocol)) {
      return '';
    }
    u.search = '';
    u.hash = '';
    return u.toString();
  } catch {
    // Never return unvalidated raw URLs on parse failure.
    return '';
  }
}

interface TextAccumulator {
  text: string;
  pendingSpace: boolean;
}

function createTextAccumulator(): TextAccumulator {
  return { text: '', pendingSpace: false };
}

function isWhitespaceCode(code: number): boolean {
  return code === 32 || (code >= 9 && code <= 13) || code === 160 ||
    code === 5760 || (code >= 8192 && code <= 8202) || code === 8232 ||
    code === 8233 || code === 8239 || code === 8287 || code === 12288 ||
    code === 65279;
}

function appendTextSeparator(acc: TextAccumulator): void {
  if (acc.text.length > 0) acc.pendingSpace = true;
}

function appendNormalizedText(acc: TextAccumulator, text: string, max: number): void {
  const limit = max + 20;
  const value = String(text || '');
  for (let i = 0; i < value.length && acc.text.length < limit; i++) {
    const code = value.charCodeAt(i);
    if (isWhitespaceCode(code)) {
      if (acc.text.length > 0) acc.pendingSpace = true;
      continue;
    }
    if (acc.pendingSpace) {
      acc.text += ' ';
      acc.pendingSpace = false;
      if (acc.text.length >= limit) break;
    }
    acc.text += value.charAt(i);
  }
}

function finishAccumulatedText(acc: TextAccumulator, max: number): string {
  return clampStr(acc.text, max);
}

function getBoundedText(el: Node, max: number): string {
  try {
    const doc = el.ownerDocument ?? document;
    const walker = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const acc = createTextAccumulator();
    let inspected = 0;
    let node = walker.nextNode();
    while (node && acc.text.length < max + 20 && inspected < TEXT_NODE_SCAN_LIMIT) {
      inspected++;
      appendTextSeparator(acc);
      const remaining = max + 20 - acc.text.length - (acc.pendingSpace ? 1 : 0);
      if (remaining <= 0) break;
      appendNormalizedText(acc, (node.nodeValue || '').slice(0, remaining), max);
      node = walker.nextNode();
    }
    return finishAccumulatedText(acc, max);
  } catch {
    return '';
  }
}

function getTextSnippet(el: Element): string {
  return getBoundedText(el, BUDGET.textSnippetMaxLength);
}

// ── Composed tree ────────────────────────────────────────────────────────

function composedParent(element: Element): Element | null {
  const slot = element.assignedSlot;
  if (slot && slot.localName === 'slot') return slot;
  const parent = element.parentNode;
  if (parent && parent.nodeType === 11) return (parent as ShadowRoot).host || null;
  return parent && parent.nodeType === 1 ? (parent as Element) : null;
}

// ── Content ──────────────────────────────────────────────────────────────

function getSelectedText(win: Window): string {
  try {
    const doc = win.document;
    const selection = win.getSelection ? win.getSelection() : null;
    if (!selection || selection.rangeCount === 0) return '';
    const acc = createTextAccumulator();
    let inspected = 0;
    for (
      let i = 0;
      i < selection.rangeCount && acc.text.length < BUDGET.selectedTextMaxLength + 20;
      i++
    ) {
      const range = selection.getRangeAt(i);
      const walkerRoot = range.commonAncestorContainer;
      const walker = doc.createTreeWalker(walkerRoot, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          if (range.intersectsNode && !range.intersectsNode(node)) {
            return NodeFilter.FILTER_REJECT;
          }
          return NodeFilter.FILTER_ACCEPT;
        },
      });
      let node: Node | null = walkerRoot.nodeType === Node.TEXT_NODE ? walkerRoot : walker.nextNode();
      while (
        node &&
        acc.text.length < BUDGET.selectedTextMaxLength + 20 &&
        inspected < TEXT_NODE_SCAN_LIMIT
      ) {
        inspected++;
        const textNode = node;
        let value = textNode.nodeValue || '';
        appendTextSeparator(acc);
        const remaining =
          BUDGET.selectedTextMaxLength + 20 - acc.text.length - (acc.pendingSpace ? 1 : 0);
        if (remaining <= 0) break;
        if (value) {
          let start = textNode === range.startContainer ? range.startOffset : 0;
          let end = textNode === range.endContainer ? range.endOffset : value.length;
          if (end > start + remaining) {
            end = start + remaining;
          }
          if (textNode === range.startContainer) {
            start = Math.min(start, value.length);
          }
          value = value.slice(start, end);
          appendNormalizedText(acc, value, BUDGET.selectedTextMaxLength);
        }
        node = walker.nextNode();
      }
    }
    return finishAccumulatedText(acc, BUDGET.selectedTextMaxLength);
  } catch {
    return '';
  }
}

/** Overdeck: no input value or secret-looking attribute value leaves the page through outerHTML. */
function scrubClone(root: Element): void {
  const elements = [root, ...Array.from(root.querySelectorAll('*'))];
  for (const element of elements) {
    if (element.localName === 'input') {
      const type = (element.getAttribute('type') || '').toLowerCase();
      if (type === 'password' || type === 'hidden') element.removeAttribute('value');
    }
    for (const attr of Array.from(element.attributes)) {
      if (containsSecret(attr.value)) element.setAttribute(attr.name, '[redacted]');
    }
  }
}

function getHtmlSnippet(el: Element): string {
  const clone = el.cloneNode(true) as Element;
  const scripts = clone.querySelectorAll('script');
  for (let i = 0; i < scripts.length; i++) {
    scripts[i]!.remove();
  }
  scrubClone(clone);
  const html = clone.outerHTML || '';
  return clampStr(html, BUDGET.htmlSnippetMaxLength);
}

function getSafeAttributes(el: Element): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (let i = 0; i < el.attributes.length; i++) {
    const attr = el.attributes[i]!;
    const name = attr.name.toLowerCase();
    const isAria = name.indexOf('aria-') === 0;
    if (!SAFE_ATTRS.has(name) && !isAria) continue;
    const value = attr.value;
    if (containsSecret(value)) {
      attrs[name] = '[redacted]';
    } else if ((name === 'href' || name === 'src' || name === 'action') && value) {
      attrs[name] = sanitizeUrl(value);
    } else if (name === 'class') {
      attrs[name] = clampStr(value, 200);
    } else {
      attrs[name] = value;
    }
  }
  return attrs;
}

// Avoid splitting huge page-controlled aria-labelledby values into an unbounded array.
function getAriaLabelledByIds(value: string): string[] {
  const ids: string[] = [];
  let tokenStart = -1;
  for (let index = 0; index <= value.length; index++) {
    const isEnd = index === value.length;
    if (!isEnd && !isWhitespaceCode(value.charCodeAt(index))) {
      if (tokenStart === -1) tokenStart = index;
      continue;
    }
    if (tokenStart !== -1) {
      ids.push(value.slice(tokenStart, index));
      tokenStart = -1;
      if (ids.length >= 32) break;
    }
  }
  return ids;
}

function getAccessibility(el: Element): BrowserGrabAccessibility {
  const doc = el.ownerDocument;
  const role = el.getAttribute('role') || el.tagName.toLowerCase();
  const ariaLabel = el.getAttribute('aria-label') || null;
  const ariaLabelledBy = el.getAttribute('aria-labelledby') || null;
  let accessibleName: string | null = null;
  if (ariaLabel) {
    accessibleName = ariaLabel;
  } else if (ariaLabelledBy) {
    const parts = getAriaLabelledByIds(ariaLabelledBy);
    const names: string[] = [];
    for (let i = 0; i < parts.length; i++) {
      const ref = doc.getElementById(parts[i]!);
      if (ref) names.push(getBoundedText(ref, 100));
    }
    if (names.length) accessibleName = names.join(' ');
  } else {
    const tag = el.tagName.toLowerCase();
    if (tag === 'button' || tag === 'a' || tag === 'label') {
      accessibleName = getBoundedText(el, 100);
    } else if (el.getAttribute('title')) {
      accessibleName = el.getAttribute('title');
    } else if (el.getAttribute('alt')) {
      accessibleName = el.getAttribute('alt');
    }
  }
  return { role, accessibleName, ariaLabel, ariaLabelledBy };
}

// ── Element context ──────────────────────────────────────────────────────

function getComputedStyleSubset(el: Element): BrowserGrabComputedStyles {
  const cs = (el.ownerDocument.defaultView ?? window).getComputedStyle(el);
  const result = {} as Record<keyof BrowserGrabComputedStyles, string>;
  for (let i = 0; i < STYLE_PROPS.length; i++) {
    const prop = STYLE_PROPS[i]!;
    result[prop] = cs.getPropertyValue(prop.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())) || '';
  }
  return result;
}

function cssEscape(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return String(value).replace(/[^a-zA-Z0-9_-]/g, (ch) => '\\' + ch);
}

function looksHashy(value: string): boolean {
  return /^[A-Za-z0-9_-]{12,}$/.test(value) && /\d/.test(value) && /[A-Z]/.test(value);
}

function getStableClasses(el: Element, maxCount: number): string[] {
  if (!el.classList) return [];
  const result: string[] = [];
  for (let i = 0; i < el.classList.length && result.length < maxCount; i++) {
    const cls = el.classList[i];
    if (!cls || cls.length > 60 || containsSecret(cls)) continue;
    if (/^css-[a-z0-9]+$/i.test(cls) || looksHashy(cls)) continue;
    result.push(cls);
  }
  return result;
}

function buildSelectorPart(el: Element): string {
  const tag = el.tagName.toLowerCase();
  const id = el.id;
  if (id && !containsSecret(id)) {
    return tag + '#' + cssEscape(id);
  }
  const classes = getStableClasses(el, 2);
  if (classes.length > 0) {
    return tag + classes.map((cls) => '.' + cssEscape(cls)).join('');
  }
  return tag;
}

function isUniqueSelector(doc: Document, selector: string): boolean {
  try {
    return doc.querySelectorAll(selector).length === 1;
  } catch {
    return false;
  }
}

function getNthOfTypeSuffix(current: Element): string {
  const tag = current.tagName;
  let index = 1;
  let sibling = current.previousElementSibling;
  while (sibling) {
    if (sibling.tagName === tag) index++;
    sibling = sibling.previousElementSibling;
  }
  if (index > 1) return ':nth-of-type(' + index + ')';

  sibling = current.nextElementSibling;
  while (sibling) {
    if (sibling.tagName === tag) return ':nth-of-type(1)';
    sibling = sibling.nextElementSibling;
  }
  return '';
}

function buildSelector(el: Element): string {
  const doc = el.ownerDocument;
  const parts: string[] = [];
  let current: Element | null = el;
  while (current && current.nodeType === Node.ELEMENT_NODE && current !== doc.body && parts.length < 10) {
    let part = buildSelectorPart(current);
    const parent: Element | null = current.parentElement;
    if (parent && !isUniqueSelector(doc, parts.concat([part]).reverse().join(' > '))) {
      part += getNthOfTypeSuffix(current);
    }
    parts.unshift(part);
    const selector = parts.join(' > ');
    if (isUniqueSelector(doc, selector)) {
      return clampStr(selector, BUDGET.selectorMaxLength);
    }
    current = parent;
  }
  return clampStr(parts.join(' > ') || el.tagName.toLowerCase(), BUDGET.selectorMaxLength);
}

function buildReadablePath(el: Element): string {
  const doc = el.ownerDocument;
  const parts: string[] = [];
  let current: Element | null = el;
  while (current && current !== doc.documentElement && parts.length < 6) {
    const tag = current.tagName.toLowerCase();
    if (tag === 'html' || tag === 'body') break;
    let label = tag;
    const aria = current.getAttribute('aria-label');
    const role = current.getAttribute('role');
    const stableClasses = getStableClasses(current, 1);
    if (current.id && !containsSecret(current.id)) {
      label = '#' + cssEscape(current.id);
    } else if (aria && !containsSecret(aria)) {
      label = tag + '[aria-label="' + clampStr(aria, 40).replace(/"/g, '\\"') + '"]';
    } else if (role && !containsSecret(role)) {
      label = tag + '[role="' + clampStr(role, 30).replace(/"/g, '\\"') + '"]';
    } else if (stableClasses.length > 0) {
      label = '.' + cssEscape(stableClasses[0]!);
    }
    parts.unshift(label);
    current = current.parentElement;
  }
  return clampStr(parts.join(' > '), BUDGET.pathMaxLength);
}

function buildFullPath(el: Element): string {
  const doc = el.ownerDocument;
  const parts: string[] = [];
  let current: Element | null = el;
  while (current && current.nodeType === Node.ELEMENT_NODE && current !== doc.documentElement && parts.length < 20) {
    parts.unshift(buildSelectorPart(current));
    current = current.parentElement;
  }
  return clampStr(parts.join(' > '), BUDGET.pathMaxLength);
}

/** Walks the siblings outward from `el`, alternating previous and next, up to the scan limit. */
function eachNearbySibling(el: Element, max: () => boolean, visit: (sibling: Element) => void): void {
  let inspected = 0;
  let previous = el.previousElementSibling;
  let next = el.nextElementSibling;
  while (!max() && inspected < NEARBY_ELEMENT_SCAN_LIMIT && (previous || next)) {
    if (previous) {
      const previousSibling = previous;
      previous = previous.previousElementSibling;
      inspected++;
      visit(previousSibling);
    }
    if (next && !max() && inspected < NEARBY_ELEMENT_SCAN_LIMIT) {
      const nextSibling = next;
      next = next.nextElementSibling;
      inspected++;
      visit(nextSibling);
    }
  }
}

function getNearbyText(el: Element): string[] {
  const results: string[] = [];
  if (!el.parentElement) return results;
  eachNearbySibling(
    el,
    () => results.length >= BUDGET.nearbyTextMaxEntries,
    (sibling) => {
      const text = getBoundedText(sibling, BUDGET.nearbyTextEntryMaxLength);
      if (text) results.push(clampStr(text, BUDGET.nearbyTextEntryMaxLength));
    },
  );
  return results;
}

function getAncestorPath(el: Element): string[] {
  const doc = el.ownerDocument;
  const path: string[] = [];
  let current = el.parentElement;
  while (current && current !== doc.documentElement && path.length < BUDGET.ancestorPathMaxEntries) {
    const tag = current.tagName.toLowerCase();
    const role = current.getAttribute('role');
    path.push(role ? tag + '[role=' + role + ']' : tag);
    current = current.parentElement;
  }
  return path;
}

function getNearbyElements(el: Element): string[] {
  const result: string[] = [];
  if (!el.parentElement) return result;
  eachNearbySibling(
    el,
    () => result.length >= BUDGET.nearbyElementsMaxEntries,
    (sibling) => {
      const rect = sibling.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return;
      let label = sibling.tagName.toLowerCase();
      const stableClasses = getStableClasses(sibling, 1);
      if (stableClasses.length > 0) label += '.' + stableClasses[0];
      const text = getBoundedText(sibling, 50);
      if (text) label += ' "' + clampStr(text, 50) + '"';
      result.push(clampStr(label, BUDGET.nearbyElementMaxLength));
    },
  );
  return result;
}

function isElementFixed(el: Element): boolean {
  const win = el.ownerDocument.defaultView ?? window;
  let current: Element | null = el;
  while (current && current !== el.ownerDocument.body) {
    const position = win.getComputedStyle(current).position;
    if (position === 'fixed' || position === 'sticky') return true;
    // Cross into the host so a fixed web component still counts for elements inside it.
    current = composedParent(current);
  }
  return false;
}

/** The element's context (Orca `extractPayload` without the React walk). */
export function elementContext(el: Element): RawElementContext {
  const doc = el.ownerDocument;
  const win = doc.defaultView ?? window;
  const rect = el.getBoundingClientRect();
  const className = el.getAttribute('class') || '';
  return {
    page: {
      sanitizedUrl: sanitizeUrl(win.location.href),
      title: doc.title || '',
      viewportWidth: win.innerWidth,
      viewportHeight: win.innerHeight,
      scrollX: win.scrollX,
      scrollY: win.scrollY,
      devicePixelRatio: win.devicePixelRatio || 1,
      capturedAt: new Date().toISOString(),
    },
    target: {
      tagName: el.tagName.toLowerCase(),
      selector: buildSelector(el),
      elementPath: buildReadablePath(el),
      fullPath: buildFullPath(el),
      cssClasses: containsSecret(className) ? '[redacted]' : clampStr(className, BUDGET.cssClassesMaxLength),
      nearbyElements: getNearbyElements(el),
      selectedText: getSelectedText(win) || null,
      isFixed: isElementFixed(el),
      reactComponents: null,
      sourceFile: null,
      textSnippet: getTextSnippet(el),
      htmlSnippet: getHtmlSnippet(el),
      attributes: getSafeAttributes(el),
      accessibility: getAccessibility(el),
      rectViewport: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      rectPage: { x: rect.x + win.scrollX, y: rect.y + win.scrollY, width: rect.width, height: rect.height },
      computedStyles: getComputedStyleSubset(el),
    },
    nearbyText: getNearbyText(el),
    ancestorPath: getAncestorPath(el),
  };
}
