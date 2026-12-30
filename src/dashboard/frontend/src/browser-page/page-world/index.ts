// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/desktop/src/preview/PageWorld.ts @ 0ac6e29b50
// upstream: apps/desktop/src/preview/PickPreload.ts @ 0ac6e29b50
// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/main/browser/element-grab/grab-guest-react-script.ts @ 7ea5734d99f
//
// PAN-6040 (browser P4, WI-9): what only the page's own JavaScript world can
// see about an element: React fibers (FR-7, D-4). The host resolves the
// selected element into the main world (D-6) and runs PAGE_WORLD_FUNCTION
// (src/lib/browser/design/page-world.generated.ts) on it with
// `Runtime.callFunctionOn`. CP-3: the same bundle is also installed at document
// start (PAGE_WORLD_INSTALL) once Design Mode has started in the tab, and stays
// for the tab's lifetime; docs/BROWSER-ARCHITECTURE.md "CP-3 result" lists what
// it leaves in the page. It combines react-grab's `getElementContext` (t3code
// PageWorld.ts; fields type-checked like PickPreload's `pageString` /
// `toStackFrame`) with Orca's fiber walk (`getReactMetadata`: up to 6
// component names and the `_debugSource` file:line:col). Everything here is
// page-controlled data, so the server re-clamps it (grab-payload.ts).
// Adaptations: no passkey bridge; a react-grab failure, or no answer for 3 s, keeps the fiber walk;
// the HTML preview is cut at 500 characters without splitting a surrogate
// pair (PickPreload `captureElement`); when react-grab cannot name the component (its hook was
// installed after React loaded) the nearest component on the fiber chain names it (CP-3).
import { getElementContext } from 'react-grab/primitives';

export interface PageWorldStackFrame {
  readonly functionName: string | null;
  readonly fileName: string | null;
  readonly lineNumber: number | null;
  readonly columnNumber: number | null;
}

export interface PageWorldContext {
  readonly selector: string | null;
  readonly htmlPreview: string | null;
  readonly componentName: string | null;
  readonly styles: string | null;
  readonly stack: PageWorldStackFrame[];
  readonly reactComponents: string | null;
  readonly sourceFile: string | null;
}

const HTML_PREVIEW_MAX_CHARS = 500;
const REACT_COMPONENTS_MAX_LENGTH = 500;
const SOURCE_FILE_MAX_LENGTH = 500;
const STACK_MAX_FRAMES = 20;
/**
 * PAN-7815 (D-5): react-grab 0.2 reads the page's scripts and source maps at the first capture on a
 * page. One that hangs would take 8 s, but the host (element-capture.ts) waits 5 s for the whole answer.
 */
const REACT_GRAB_TIMEOUT_MS = 3_000;

const SECRET_PATTERNS = [
  'access_token', 'auth_token', 'api_key', 'apikey', 'client_secret',
  'oauth_state', 'x-amz-', 'session_id', 'sessionid', 'csrf',
  'secret', 'password', 'passwd',
];

// ── Field checks (t3code PickPreload) ─────────────────────────────────────

const pageField = (source: unknown, key: string): unknown =>
  typeof source === 'object' && source !== null ? (source as Record<string, unknown>)[key] : undefined;
const pageString = (source: unknown, key: string): string | null => {
  const value = pageField(source, key);
  return typeof value === 'string' ? value : null;
};
const pageNumber = (source: unknown, key: string): number | null => {
  const value = pageField(source, key);
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
};
const toStackFrame = (frame: unknown): PageWorldStackFrame => ({
  functionName: pageString(frame, 'functionName'),
  fileName: pageString(frame, 'fileName'),
  lineNumber: pageNumber(frame, 'lineNumber'),
  columnNumber: pageNumber(frame, 'columnNumber'),
});

function htmlPreview(html: string | null): string | null {
  if (html === null || html.length <= HTML_PREVIEW_MAX_CHARS) return html;
  const before = html.charCodeAt(HTML_PREVIEW_MAX_CHARS - 1);
  const after = html.charCodeAt(HTML_PREVIEW_MAX_CHARS);
  const splitPair = before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
  return html.slice(0, splitPair ? HTML_PREVIEW_MAX_CHARS - 1 : HTML_PREVIEW_MAX_CHARS);
}

// ── Orca fiber walk (grab-guest-react-script.ts) ──────────────────────────

interface FiberLike {
  type?: unknown;
  elementType?: unknown;
  return?: FiberLike | null;
  _debugSource?: { fileName?: unknown; lineNumber?: unknown; columnNumber?: unknown } | null;
  _debugOwner?: FiberLike | null;
}

type NamedType = { displayName?: unknown; name?: unknown; render?: NamedType; type?: NamedType };

function clampStr(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, max) + ' (truncated)';
}

function containsSecret(value: string): boolean {
  const lower = value.toLowerCase();
  return SECRET_PATTERNS.some((pattern) => lower.indexOf(pattern) !== -1);
}

function getFiberFromElement(el: Element): FiberLike | null {
  const keys = Object.keys(el);
  for (let i = 0; i < keys.length; i++) {
    if (keys[i]!.indexOf('__reactFiber$') === 0 || keys[i]!.indexOf('__reactInternalInstance$') === 0) {
      try {
        return ((el as unknown as Record<string, unknown>)[keys[i]!] as FiberLike) || null;
      } catch {
        return null;
      }
    }
  }
  return null;
}

const nameOf = (type: NamedType | undefined): string | null => {
  const name = type?.displayName || type?.name;
  return typeof name === 'string' && name ? name : null;
};

function getComponentNameFromFiber(fiber: FiberLike | null): string | null {
  if (!fiber) return null;
  const type = (fiber.type || fiber.elementType) as NamedType | string | undefined;
  if (!type || typeof type === 'string') return null;
  return nameOf(type) ?? nameOf(type.render) ?? nameOf(type.type);
}

function shouldSkipReactName(name: string | null): boolean {
  if (!name || name.length <= 2) return true;
  return /^(Fragment|Root|Routes|Route|Outlet|Provider|Consumer|Profiler|Suspense)$/.test(name) ||
    /(?:Boundary|BoundaryHandler|Router|Provider|Consumer|Context|Wrapper)$/.test(name) ||
    /^(Inner|Outer|Client|Server|RSC|Dev|React|Hot)/.test(name);
}

function cleanSourcePath(path: unknown): string {
  if (!path) return '';
  return String(path)
    .replace(/[?#].*$/, '')
    .replace(/^turbopack:\/\/\/\[project\]\//, '')
    .replace(/^webpack-internal:\/\/\/\.\//, '')
    .replace(/^webpack-internal:\/\/\//, '')
    .replace(/^webpack:\/\/\/\.\//, '')
    .replace(/^webpack:\/\/\//, '')
    .replace(/^turbopack:\/\/\//, '')
    .replace(/^https?:\/\/[^/]+\//, '')
    .replace(/^file:\/\/\//, '/')
    .replace(/^\([^)]+\)\/\.\//, '')
    .replace(/^\.\//, '');
}

export function getReactMetadata(el: Element): { reactComponents: string | null; sourceFile: string | null } {
  try {
    let fiber = getFiberFromElement(el);
    const components: string[] = [];
    let sourceFile: string | null = null;
    let depth = 0;
    while (fiber && depth < 35) {
      const name = getComponentNameFromFiber(fiber);
      if (name && !shouldSkipReactName(name) && components.indexOf(name) === -1 && components.length < 6) {
        components.push(name);
      }
      const source = fiber._debugSource || (fiber._debugOwner && fiber._debugOwner._debugSource);
      if (!sourceFile && source && source.fileName && source.lineNumber) {
        sourceFile = cleanSourcePath(source.fileName) + ':' + String(source.lineNumber) +
          (source.columnNumber !== undefined ? ':' + String(source.columnNumber) : '');
        if (containsSecret(sourceFile)) {
          sourceFile = null;
        }
      }
      fiber = fiber.return ?? null;
      depth++;
    }
    return {
      reactComponents: components.length > 0
        ? clampStr(components.slice().reverse().map((c) => '<' + c + '>').join(' '), REACT_COMPONENTS_MAX_LENGTH)
        : null,
      sourceFile: sourceFile ? clampStr(sourceFile, SOURCE_FILE_MAX_LENGTH) : null,
    };
  } catch {
    return { reactComponents: null, sourceFile: null };
  }
}

/**
 * Overdeck (CP-3): the nearest named component on the fiber chain. react-grab names the component
 * only when its devtools hook was installed before React loaded; this names it either way.
 */
export function nearestComponentName(el: Element): string | null {
  try {
    let fiber = getFiberFromElement(el);
    for (let depth = 0; fiber && depth < 35; depth += 1) {
      const name = getComponentNameFromFiber(fiber);
      if (name && !shouldSkipReactName(name)) return name;
      fiber = fiber.return ?? null;
    }
  } catch {
    // Page-controlled objects may throw on access.
  }
  return null;
}

// ── Entry ─────────────────────────────────────────────────────────────────

/** Fibers and elements cannot cross back to the host, so only plain, checked fields are returned. */
export async function elementContext(element: Element): Promise<PageWorldContext> {
  const react = getReactMetadata(element);
  let context: unknown = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    context = await Promise.race([
      getElementContext(element),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), REACT_GRAB_TIMEOUT_MS); }),
    ]);
  } catch {
    context = null;
  } finally {
    clearTimeout(timer);
  }
  const stack = pageField(context, 'stack');
  return {
    selector: pageString(context, 'selector'),
    htmlPreview: htmlPreview(pageString(context, 'htmlPreview')),
    componentName: pageString(context, 'componentName') ?? nearestComponentName(element),
    styles: pageString(context, 'styles'),
    stack: Array.isArray(stack) ? stack.slice(0, STACK_MAX_FRAMES).map(toStackFrame) : [],
    reactComponents: react.reactComponents,
    sourceFile: react.sourceFile,
  };
}
