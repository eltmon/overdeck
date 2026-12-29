// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/preview/ServerBrowserPage.ts @ 3001ddd865
//
// PAN-6042 (browser epic PAN-6035, pillar P6): `browser_snapshot`. Ported: `SNAPSHOT_SCRIPT`,
// `MASKED_VALUE`, `DOTTED_SCRIPT`, `VALUE_TOO_LONG`, `openReaders`, `answered`,
// `dottedPattern`, `TREE_LINE`, `maskTree`, `withoutTreeDataPayloads`, `pngSize`, `jpegSize`,
// `scaledSize`, `readPageMetrics`, `SHRINK_IMAGE`, `shrinkImage`, `captureViewport`,
// `shrinkPng`, `renderingOf`, `capture` and `runSnapshot` with their constants.
// Adaptations: errors are `BrowserAgentError` with PRD D-24 codes; the screenshot is taken only
// when the agent asks for an image (`includeImage` / `save`), so t3code's metadata-only JPEG
// path is dropped; the isolated worlds are named `overdeck-agent`. Overdeck adds the Orca
// snapshot flags (`selector`, `depth`, `interactive`, `compact`, `urls`, `delta`, `save`)
// applied to the tree after masking, and the `untrusted` marker (PRD D-13).
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type {
  BrowserAutomationActionEvent,
  BrowserAutomationConsoleEntry,
  BrowserAutomationNetworkEntry,
  BrowserAutomationSnapshot,
  BrowserAutomationSnapshotFlags,
} from '@overdeck/contracts';
import type { CDPSession, Frame, Page } from 'playwright-core';

import { BrowserAgentError, invalidateRefs, issueRefs, refsFor } from './agent-refs.js';
import { withoutDataPayload } from './tab-diagnostics.js';

export const MAX_VISIBLE_TEXT_LENGTH = 20_000;
export const MAX_SCREENSHOT_WIDTH = 1280;
// Two attempts must fit in a snapshot's 10-second deadline.
export const SCREENSHOT_TIMEOUT_MS = 3_000;
// Bound isolated-world JPEG shrinking so a JS dialog or busy page falls back instead of dropping stills.
const SHRINK_STILL_TIMEOUT_MS = 500;
export const SNAPSHOT_TIMEOUT_MS = 10_000;
export const FRAME_ANSWER_MS = 1_000;
export const MASKED_VALUE = '••••••••';
export const VALUE_TOO_LONG = 'A password field holds a value too long to hide, so no snapshot was taken.';

const WORLD = 'overdeck-agent';

const SNAPSHOT_SCRIPT = `(() => {
  return {
    url: location.href,
    title: document.title,
    loading: document.readyState !== "complete",
    visibleText: document.body?.innerText || "",
  };
})()`;

// Include password and CSS-masked text in open shadow roots, normalized like accessible text.
export const DOTTED_SCRIPT = `(() => {
  const values = [];
  const visit = (root) => {
    for (const element of root.querySelectorAll("*")) {
      if (element.shadowRoot) visit(element.shadowRoot);
      const field = element.localName === "input" || element.localName === "textarea";
      if (!field && !element.isContentEditable) continue;
      const dots = getComputedStyle(element).getPropertyValue("-webkit-text-security");
      if (element.type !== "password" && (dots === "none" || dots === "")) continue;
      // Raw as page text shows it, and normalized as the tree does.
      for (const value of field ? [element.value, element.defaultValue] : [element.textContent ?? ""])
        values.push(value, value.replace(/[\\u200b\\u00ad]/g, "").trim().replace(/\\s+/g, " "));
    }
  };
  visit(document);
  return [...new Set(values.filter((value) => value.trim()))];
})()`;

const pageChanged = () =>
  new BrowserAgentError('browser_interrupted', 'The page changed while capturing its snapshot. Take another snapshot.');

type SnapshotStage = 'metrics' | 'frames' | 'page state' | 'screenshot' | 'accessibility tree';

/**
 * Running stages are counted, since a retry can overlap the previous attempt's unanswered
 * screenshot. A stage whose own timeout fired has stopped running but is still the cause.
 */
interface SnapshotStages {
  readonly running: Map<SnapshotStage, number>;
  readonly timedOut: Set<SnapshotStage>;
}

const snapshotTimedOut = (stages?: SnapshotStages) =>
  new BrowserAgentError('browser_timeout', `Snapshot capture timed out after ${SNAPSHOT_TIMEOUT_MS}ms. Try the snapshot again.`, {
    timeoutMs: SNAPSHOT_TIMEOUT_MS,
    pendingStages: stages ? [...new Set([...stages.timedOut, ...stages.running.keys()])] : [],
  });

const frameUnanswered = () =>
  new BrowserAgentError(
    'browser_timeout',
    `A frame on the page didn't answer within ${FRAME_ANSWER_MS}ms, so its content couldn't be checked for hidden values. Try the snapshot again.`,
    { timeoutMs: FRAME_ANSWER_MS, pendingStages: ['frames'] },
  );

const isTimeout = (cause: unknown) => cause instanceof Error && cause.name === 'TimeoutError';

/** Reuse one CDP session per out-of-process frame across snapshots. */
const frameSessions = new WeakMap<Frame, Promise<CDPSession>>();

/** Returns undefined on failure or frame timeout. */
const answered = <A>(promise: Promise<A>) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), FRAME_ANSWER_MS);
  });
  return Promise.race([promise.catch(() => undefined), late]).finally(() => clearTimeout(timer));
};

interface FrameTreeNode {
  readonly frame: { readonly id: string };
  readonly childFrames?: readonly FrameTreeNode[];
}

/** Isolated worlds prevent spoofing. Missing own-frame reads or changed frames fail; other missing reads return undefined. */
const openReaders = async (page: Page, cdp: CDPSession) => {
  const frames = page.frames();
  const owners = new Map<Frame, CDPSession | undefined>(
    await Promise.all(
      frames.map(async (frame) => {
        if (frame === page.mainFrame()) return [frame, cdp] as const;
        const session = frameSessions.get(frame) ?? page.context().newCDPSession(frame);
        frameSessions.set(frame, session);
        try {
          return [frame, await session] as const;
        } catch {
          // An in-process frame has no session of its own; its parent's session reads it.
          frameSessions.delete(frame);
          return [frame, undefined] as const;
        }
      }),
    ),
  );
  const ownerOf = (frame: Frame): CDPSession | null => {
    const owner = owners.get(frame);
    if (owner !== undefined) return owner;
    const parent = frame.parentFrame();
    return parent ? ownerOf(parent) : null;
  };
  const sessionReader = (frame: Frame, session: CDPSession) => {
    const owned = frames.filter((each) => ownerOf(each) === session);
    const open = async () => {
      const { frameTree } = (await session.send('Page.getFrameTree')) as { frameTree: FrameTreeNode };
      const ids = (node: FrameTreeNode): string[] => [node.frame.id, ...(node.childFrames ?? []).flatMap(ids)];
      // A frame Playwright knows but this session doesn't would go unread.
      if (ids(frameTree).length !== owned.length) throw pageChanged();
      return Promise.all(
        ids(frameTree).map(async (frameId) => {
          const world = (await session.send('Page.createIsolatedWorld', { frameId, worldName: WORLD })) as {
            executionContextId: number;
          };
          return world.executionContextId;
        }),
      );
    };
    let contexts: ReturnType<typeof open> | undefined;
    const read = async () => {
      const values = (contexts ??= open()).then((ids) =>
        Promise.all(
          ids.map(async (contextId) => {
            const { result, exceptionDetails } = (await session.send('Runtime.evaluate', {
              contextId,
              expression: DOTTED_SCRIPT,
              returnByValue: true,
            })) as { result: { value: unknown }; exceptionDetails?: unknown };
            if (exceptionDetails) throw pageChanged();
            return result.value as string[];
          }),
        ),
      );
      try {
        return (await values).flat();
      } catch (cause) {
        // The frame may have moved to another process; the next snapshot opens a new session.
        if (session !== cdp) {
          frameSessions.delete(frame);
          void session.detach().catch(() => undefined);
        }
        throw cause;
      }
    };
    return { frames: owned, read };
  };
  const readers = [
    sessionReader(page.mainFrame(), cdp),
    ...frames.flatMap((frame) => {
      const owner = owners.get(frame);
      return owner && owner !== cdp ? [sessionReader(frame, owner)] : [];
    }),
  ];
  return {
    readers,
    read: async (before?: ReadonlyArray<unknown>) => {
      const now = page.frames();
      if (now.length !== frames.length || now.some((frame, i) => frame !== frames[i])) throw pageChanged();
      return Promise.all(
        readers.map((reader, i) => {
          if (i === 0) return reader.read().catch(() => Promise.reject(pageChanged()));
          return before && !before[i] ? undefined : answered(reader.read());
        }),
      );
    },
  };
};

/** Short values need word boundaries to avoid masking unrelated text. */
export const dottedPattern = (values: ReadonlyArray<string>) => {
  const sources = values
    .flatMap((value) => {
      const json = JSON.stringify(value).slice(1, -1);
      // Playwright writes control characters like JSON does, with \xNN for the unnamed ones.
      const quoted = value.replace(/[\\"\p{Cc}]/gu, (char) =>
        '\\"\b\f\n\r\t'.includes(char) ? JSON.stringify(char).slice(1, -1) : `\\x${char.charCodeAt(0).toString(16).padStart(2, '0')}`,
      );
      const forms = [value, json, quoted].flatMap((form) => [form, form.replaceAll("'", "''")]);
      return [...new Set(forms)].map((form) => ({ form, word: value.length < 4 }));
    })
    // Longest first, so a form inside another never leaves the rest showing.
    .sort((a, b) => b.form.length - a.form.length)
    .map(({ form, word }) => {
      const literal = form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return word ? `(?<![\\p{L}\\p{N}_])${literal}(?![\\p{L}\\p{N}_])` : literal;
    });
  if (sources.length === 0) return undefined;
  try {
    const pattern = new RegExp(sources.join('|'), 'gu');
    // Force regex compilation for one-byte and two-byte strings now; size errors name every value.
    pattern.test('');
    pattern.test('\u2022');
    return pattern;
  } catch {
    throw new BrowserAgentError('bad_request', VALUE_TOO_LONG);
  }
};

// Playwright single-quotes keys containing ': ' and leaves /.../ names unquoted. Recognize only its attributes so name text cannot spoof them.
const TREE_LINE =
  /^(\s*- '?[^\s"':]+)( "(?:[^"\\]|\\.)*"| \/(?:.*?\/)?)?((?: \[(?:active|aria-hidden|checked(?:=mixed)?|disabled|expanded|invalid(?:=\w+)?|level=\d+|pressed(?:=mixed)?|required|selected|ref=(?:f\d+)?e\d+|cursor=pointer|box=-?\d+,-?\d+,\d+,\d+)\])*'?)(:.*)?$/;

/** Preserve roles and attributes so refs work; unquoted /.../ names can make matches cross boundaries. */
export const maskTree = (tree: string, dotted: RegExp) =>
  tree
    .split('\n')
    .map((line) => {
      const node = TREE_LINE.exec(line);
      const name = node?.[1]?.length ?? 0;
      const attributes = name + (node?.[2]?.length ?? 0);
      const end = attributes + (node?.[3]?.length ?? 0);
      const kept = (from: number, to: number) => to <= name || (from >= attributes && to <= end);
      return line.replace(dotted, (match: string, offset: number) => (kept(offset, offset + match.length) ? match : MASKED_VALUE));
    })
    .join('\n');

// Split on LF alone: a value keeps any U+2028 that a multiline regex would treat as a line end.
const withoutTreeDataPayloads = (tree: string) =>
  tree
    .split('\n')
    .map((line) => {
      const url = /^(\s*- \/(?:url|baseURI): )(.*)$/s.exec(line);
      return url ? url[1] + withoutDataPayload(url[2]!) : line;
    })
    .join('\n');

/** Chromium sizes the capture, so the reported size is read from the PNG header. */
export const pngSize = (base64: string) => {
  const header = Buffer.from(base64.slice(0, 32), 'base64');
  return { width: header.readUInt32BE(16), height: header.readUInt32BE(20) };
};

export const jpegSize = (base64: string) => {
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8) throw new Error('Invalid JPEG screenshot.');
  let offset = 2;
  while (offset < bytes.length) {
    if (bytes[offset++] !== 0xff) throw new Error('Invalid JPEG screenshot.');
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === undefined || marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) break;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) break;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (length < 7) break;
      const height = bytes.readUInt16BE(offset + 3);
      const width = bytes.readUInt16BE(offset + 5);
      if (width && height) return { width, height };
      break;
    }
    offset += length;
  }
  throw new Error('Invalid JPEG screenshot.');
};

export const scaledSize = (size: { readonly width: number; readonly height: number }, scale: number) =>
  scale < 1 ? { width: Math.round(size.width * scale), height: Math.round(size.height * scale) } : size;

/**
 * A page's display ratio and CSS viewport, read in an isolated world since page script can
 * reassign `devicePixelRatio`, `innerWidth`, and `innerHeight` in its own, and its page zoom.
 */
export const readPageMetrics = async (cdp: CDPSession) => {
  const { frameTree } = (await cdp.send('Page.getFrameTree')) as { frameTree: FrameTreeNode };
  const { executionContextId } = (await cdp.send('Page.createIsolatedWorld', {
    frameId: frameTree.frame.id,
    worldName: `${WORLD}-metrics`,
  })) as { executionContextId: number };
  let { cssVisualViewport } = (await cdp.send('Page.getLayoutMetrics')) as { cssVisualViewport: { zoom?: number } };
  // Zoom applies asynchronously; bracket the CSS metrics to reject a torn read.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const zoom = cssVisualViewport.zoom ?? 1;
    const { result } = (await cdp.send('Runtime.evaluate', {
      expression: '({ ratio: devicePixelRatio, width: innerWidth, height: innerHeight })',
      contextId: executionContextId,
      returnByValue: true,
    })) as { result: { value: { ratio: number; width: number; height: number } } };
    ({ cssVisualViewport } = (await cdp.send('Page.getLayoutMetrics')) as { cssVisualViewport: { zoom?: number } });
    if ((cssVisualViewport.zoom ?? 1) === zoom) return { ...result.value, zoom };
  }
  throw new Error("The page's zoom kept changing while the snapshot read its size. Try the snapshot again.");
};

/** Runs in the page's own isolated world, as the server has no image library. */
const SHRINK_IMAGE = `async function (encoded, mimeType, width, height, quality) {
  const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], { type: mimeType }));
  // Namespaced, as an XML document's createElement makes a plain element with no getContext.
  const canvas = document.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  context.imageSmoothingQuality = "high";
  context.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  const prefix = "data:" + mimeType + ";base64,";
  const url = quality === undefined ? canvas.toDataURL(mimeType) : canvas.toDataURL(mimeType, quality);
  return url.slice(prefix.length);
}`;

const shrinkImage = async (
  cdp: CDPSession,
  encoded: string,
  mimeType: 'image/png' | 'image/jpeg',
  width: number,
  height: number,
  quality?: number,
) => {
  const { frameTree } = (await cdp.send('Page.getFrameTree')) as { frameTree: FrameTreeNode };
  const { executionContextId } = (await cdp.send('Page.createIsolatedWorld', {
    frameId: frameTree.frame.id,
    worldName: `${WORLD}-screenshot`,
  })) as { executionContextId: number };
  const { result, exceptionDetails } = (await cdp.send('Runtime.callFunctionOn', {
    functionDeclaration: SHRINK_IMAGE,
    executionContextId,
    arguments: [{ value: encoded }, { value: mimeType }, { value: width }, { value: height }, ...(quality === undefined ? [] : [{ value: quality }])],
    awaitPromise: true,
    returnByValue: true,
  })) as { result: { value: unknown }; exceptionDetails?: unknown };
  if (exceptionDetails) throw new Error('The snapshot could not shrink its screenshot.');
  return result.value as string;
};

// Never pass a clip scale: Chromium mirrors the top-left of the page into a `backdrop-filter`
// in any capture it shrinks.
export const captureViewport = async (
  cdp: CDPSession,
  options: {
    readonly format: 'png' | 'jpeg';
    readonly quality?: number;
    readonly maxWidth?: number;
    readonly maxHeight?: number;
    readonly timeoutMs?: number;
  },
) => {
  const timeoutMs = options.timeoutMs ?? SCREENSHOT_TIMEOUT_MS;
  const deadline = performance.now() + timeoutMs;
  const capture = cdp.send('Page.captureScreenshot', {
    format: options.format,
    ...(options.quality === undefined ? {} : { quality: options.quality }),
  }) as Promise<{ data: string }>;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new BrowserAgentError('browser_timeout', 'The browser is not producing screenshot frames. Try again.')),
      timeoutMs,
    );
  });
  // A capture can stay pending forever; this deadline also releases a viewer's still-capture lock.
  const { data } = await Promise.race([capture, expired]).finally(() => clearTimeout(timer));
  if (options.format !== 'jpeg' || (options.maxWidth === undefined && options.maxHeight === undefined)) return data;
  let size: { readonly width: number; readonly height: number };
  try {
    size = jpegSize(data);
  } catch {
    return data;
  }
  const maxWidth = options.maxWidth ?? size.width;
  const maxHeight = options.maxHeight ?? size.height;
  if (size.width <= maxWidth && size.height <= maxHeight) return data;
  const shrinkBudgetMs = Math.min(SHRINK_STILL_TIMEOUT_MS, deadline - performance.now());
  if (shrinkBudgetMs <= 0) return data;
  const scale = Math.min(maxWidth / size.width, maxHeight / size.height);
  const width = Math.max(1, Math.round(size.width * scale));
  const height = Math.max(1, Math.round(size.height * scale));
  let shrinkTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const shrunk = shrinkImage(
      cdp,
      data,
      'image/jpeg',
      width,
      height,
      options.quality === undefined ? undefined : Math.min(1, Math.max(0.01, options.quality / 100)),
    );
    shrunk.catch(() => undefined);
    return await Promise.race([
      shrunk,
      new Promise<string>((resolve) => {
        shrinkTimer = setTimeout(() => resolve(data), shrinkBudgetMs);
      }),
    ]);
  } catch {
    return data;
  } finally {
    clearTimeout(shrinkTimer);
  }
};

export const shrinkPng = (cdp: CDPSession, png: string, scale: number) => {
  const size = pngSize(png);
  return shrinkImage(cdp, png, 'image/png', Math.round(size.width * scale), Math.round(size.height * scale));
};

// ── Orca snapshot flags (PRD §5.5) ───────────────────────────────────────

const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'checkbox',
  'radio',
  'combobox',
  'listbox',
  'option',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'tab',
  'switch',
  'slider',
  'spinbutton',
  'treeitem',
]);

const roleOf = (line: string) => /^\s*- '?([a-z][\w-]*)/.exec(line)?.[1];

/** `interactive`: keep only interactive roles and `[cursor=pointer]` lines, at their indentation. */
export const interactiveLines = (tree: string) =>
  tree
    .split('\n')
    .filter((line) => INTERACTIVE_ROLES.has(roleOf(line) ?? '') || line.includes('[cursor=pointer]'))
    .join('\n');

/** `compact`: drop generic / group / none lines with no name, no ref and no text after the colon. */
export const compactLines = (tree: string) =>
  tree
    .split('\n')
    .filter((line) => !/^\s*- (?:generic|group|none)(?: \[(?!ref=)[^\]]*\])*:?\s*$/.test(line))
    .join('\n');

/** `urls: false`: drop the `- /url:` lines, and the `- /baseURI:` line a frame's links are relative to. */
export const withoutUrlLines = (tree: string) =>
  tree
    .split('\n')
    .filter((line) => !/^\s*- \/(?:url|baseURI):/.test(line))
    .join('\n');

const deltaKey = (line: string) => line.replace(/ \[(?:ref|box)=[^\]]*\]/g, '');

/**
 * `delta`: the lines added and removed since `previous` (both compared without refs and boxes).
 * Added lines keep their refs so the agent can act on them; `lines` is the next baseline.
 */
export const snapshotDelta = (tree: string, previous: readonly string[]) => {
  const lines = tree.split('\n').filter((line) => line.trim() !== '');
  const keys = lines.map(deltaKey);
  const remaining = new Map<string, number>();
  for (const key of previous) remaining.set(key, (remaining.get(key) ?? 0) + 1);
  const added: string[] = [];
  keys.forEach((key, i) => {
    const count = remaining.get(key) ?? 0;
    if (count > 0) remaining.set(key, count - 1);
    else added.push(lines[i]!);
  });
  const removed = [...remaining].flatMap(([key, count]) => Array<string>(count).fill(key));
  return { added, removed, baseline: keys };
};

/** Where `save` writes a capture: `~/.overdeck/tmp/browser-captures/<agent id>/<tabId>-<epoch ms>.png`. */
export async function saveCapture(input: {
  readonly overdeckHome: string;
  readonly agentId: string;
  readonly tabId: string;
  readonly now: number;
  readonly base64: string;
  readonly extension: 'png' | 'jpeg';
}): Promise<string> {
  const safe = (part: string) => part.replace(/[^\w.-]/g, '_');
  const dir = path.join(input.overdeckHome, 'tmp', 'browser-captures', safe(input.agentId));
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${safe(input.tabId)}-${input.now}.${input.extension === 'jpeg' ? 'jpg' : 'png'}`);
  await writeFile(file, Buffer.from(input.base64, 'base64'), { mode: 0o600 });
  return file;
}

// ── Capture ──────────────────────────────────────────────────────────────

export interface AgentSnapshotInput {
  readonly page: Page;
  readonly cdp: CDPSession;
  /** Headless pages render at the scale the server set. */
  readonly renderScale: number;
  readonly flags: BrowserAutomationSnapshotFlags;
  readonly consoleEntries: readonly BrowserAutomationConsoleEntry[];
  readonly networkEntries: readonly BrowserAutomationNetworkEntry[];
  readonly actionTimeline: readonly BrowserAutomationActionEvent[];
  /** The agent's `delta` baseline for this tab (agent-sessions keeps it). */
  readonly deltaBaseline?: {
    readonly get: () => readonly string[] | undefined;
    readonly set: (lines: readonly string[]) => void;
  };
  /** Where `save` writes, and the names it uses. */
  readonly save?: { readonly overdeckHome: string; readonly agentId: string; readonly tabId: string; readonly now: () => number };
}

const capture = async (input: AgentSnapshotInput, deadline: number, stages: SnapshotStages): Promise<BrowserAutomationSnapshot> => {
  const { running } = stages;
  const track = async <A>(stage: SnapshotStage, operation: () => Promise<A>) => {
    running.set(stage, (running.get(stage) ?? 0) + 1);
    try {
      const result = await operation();
      stages.timedOut.delete(stage);
      return result;
    } catch (cause) {
      if (isTimeout(cause)) stages.timedOut.add(stage);
      throw cause;
    } finally {
      const count = (running.get(stage) ?? 1) - 1;
      if (count === 0) running.delete(stage);
      else running.set(stage, count);
    }
  };
  const { flags } = input;
  const wantsImage = flags.includeImage === true || flags.save === true;
  const viewport = input.page.viewportSize() ?? { width: 1280, height: 800 };
  const scale = Math.min(1, MAX_SCREENSHOT_WIDTH / (viewport.width * input.renderScale));
  const state = refsFor(input.page);
  invalidateRefs(input.page);
  const generation = state.generation;
  const { readers, read } = await track('frames', () => openReaders(input.page, input.cdp));
  const before = await track('frames', () => read());
  // Bracket the tree with value reads to detect changes; await tree completion before retrying failed captures.
  const pageAndScreenshot = Promise.all([
    track(
      'page state',
      () => input.page.evaluate(SNAPSHOT_SCRIPT) as Promise<Pick<BrowserAutomationSnapshot, 'url' | 'title' | 'loading' | 'visibleText'>>,
    ),
    wantsImage
      ? track('screenshot', () =>
          captureViewport(input.cdp, { format: 'png' }).then(async (full) => (scale < 1 ? shrinkPng(input.cdp, full, scale) : full)),
        )
      : Promise.resolve(undefined),
  ]);
  void pageAndScreenshot.catch(() => undefined);
  // Leaves time for the second read; a frame that never loads holds the tree until then.
  const options = {
    mode: 'ai' as const,
    boxes: true,
    timeout: Math.max(1, deadline - Date.now() - 2_000),
    ...(flags.depth === undefined ? {} : { depth: flags.depth }),
  };
  const tree = await track('accessibility tree', () =>
    flags.selector === undefined ? input.page.ariaSnapshot(options) : input.page.locator(flags.selector).ariaSnapshot(options),
  );
  const after = await track('frames', () => read(before));
  // A value that changed meanwhile may be in the tree under neither reading.
  if (after.some((values, i) => values && JSON.stringify(values) !== JSON.stringify(before[i]))) throw pageChanged();
  const dotted = dottedPattern(after.flatMap((values) => values ?? []));
  // Unread frames can expose values only if their content appears in the tree.
  const unread = readers.flatMap((reader, i) => (after[i] ? [] : reader.frames));
  const filled = /^\s*- iframe (?:\[active\] )?\[ref=(\S+?)\].*:$/gm;
  for (const [, ref] of unread.length ? tree.matchAll(filled) : []) {
    const iframe = await track('frames', () => input.page.locator(`aria-ref=${ref}`).elementHandle({ timeout: 2_000 }));
    if (!iframe) throw pageChanged();
    const frame = await track('frames', () => iframe.contentFrame());
    void iframe.dispose().catch(() => undefined);
    if (frame && unread.includes(frame)) throw frameUnanswered();
  }
  const [page, screenshot] = await pageAndScreenshot;
  if (state.generation !== generation) throw pageChanged();
  const mask = (text: string) => (dotted ? text.replace(dotted, MASKED_VALUE) : text);
  // Redacted before the cut, so a payload crossing it can't leave its start showing, and before
  // masking, which could hide the `data:` scheme behind a password value's dots.
  let shaped = withoutTreeDataPayloads(tree);
  if (dotted) shaped = maskTree(shaped, dotted);
  if (flags.urls !== true) shaped = withoutUrlLines(shaped);
  if (flags.compact === true) shaped = compactLines(shaped);
  if (flags.interactive === true) shaped = interactiveLines(shaped);
  const accessibilityTree = issueRefs(state, generation, shaped.slice(0, MAX_VISIBLE_TEXT_LENGTH));
  let delta: { added: string[]; removed: string[] } | undefined;
  if (flags.delta === true && input.deltaBaseline) {
    const previous = input.deltaBaseline.get();
    const next = snapshotDelta(accessibilityTree, previous ?? []);
    input.deltaBaseline.set(next.baseline);
    if (previous !== undefined) delta = { added: next.added, removed: next.removed };
  }
  const image = screenshot === undefined ? undefined : { mimeType: 'image/png' as const, data: screenshot, ...pngSize(screenshot) };
  const screenshotPath =
    image && flags.save === true && input.save
      ? await saveCapture({
          overdeckHome: input.save.overdeckHome,
          agentId: input.save.agentId,
          tabId: input.save.tabId,
          now: input.save.now(),
          base64: image.data,
          extension: 'png',
        })
      : undefined;
  return {
    ...page,
    url: withoutDataPayload(page.url),
    // Mask text before truncating so a value crossing the cut cannot leak its prefix.
    visibleText: mask(page.visibleText).slice(0, MAX_VISIBLE_TEXT_LENGTH),
    accessibilityTree: delta ? null : accessibilityTree,
    ...(delta ? { delta } : {}),
    consoleEntries: [...input.consoleEntries],
    networkEntries: [...input.networkEntries],
    actionTimeline: [...input.actionTimeline],
    ...(image && flags.includeImage === true ? { screenshot: image } : {}),
    ...(screenshotPath ? { screenshotPath } : {}),
    untrusted: true,
  };
};

/** Snapshots begun per page; observers' snapshots aren't queued, so two can overlap. */
const snapshotTurns = new WeakMap<Page, number>();

/** Take a masked snapshot, retrying once if the page changed during the capture. */
export const snapshot = async (input: AgentSnapshotInput): Promise<BrowserAutomationSnapshot> => {
  const deadline = Date.now() + SNAPSHOT_TIMEOUT_MS;
  const stages: SnapshotStages = { running: new Map(), timedOut: new Set() };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(snapshotTimedOut(stages)), SNAPSHOT_TIMEOUT_MS);
  });
  const turn = (snapshotTurns.get(input.page) ?? 0) + 1;
  snapshotTurns.set(input.page, turn);
  // Retry only before the deadline and the next snapshot, whose refs a later retry would revoke.
  const captured = capture(input, deadline, stages).catch((cause: unknown) =>
    Date.now() < deadline &&
    snapshotTurns.get(input.page) === turn &&
    !(cause instanceof Error && cause.message === VALUE_TOO_LONG)
      ? capture(input, deadline, stages)
      : Promise.reject(cause),
  );
  try {
    return await Promise.race([captured, expired]);
  } catch (cause) {
    throw isTimeout(cause) ? snapshotTimedOut(stages) : cause;
  } finally {
    clearTimeout(timer);
  }
};
