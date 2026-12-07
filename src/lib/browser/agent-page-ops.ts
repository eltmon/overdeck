/**
 * Agent browser page operations (PAN-6042 WI-13): snapshot, screenshot, act, query, evaluate
 * and wait, built on the tab operations of agent-browser.ts and the ports in agent-snapshot.ts,
 * agent-actions.ts, agent-actions-extra.ts and agent-effects.ts.
 *
 * Reads (snapshot, screenshot, query, wait without `fn`) run on the observe lane and work while
 * a person controls the tab. Mutations (act, evaluate, wait with `fn`) claim the tab first
 * (D-5). `evaluate` and `wait fn` are refused on foreign-profile tabs, since page script can
 * read `document.cookie` (D-9). Upload paths must lie inside the caller's roots (D-10). Page
 * text answers carry `untrusted: true` (D-13).
 */
import { createHash } from 'node:crypto';
import { realpath as fsRealpath } from 'node:fs/promises';

import {
  BrowserAutomationActInputs,
  type BrowserAutomationActInput,
  type BrowserAutomationActResult,
  type BrowserAutomationEvaluateInput,
  type BrowserAutomationQuery,
  type BrowserAutomationScreenshotInput,
  type BrowserAutomationScreenshotResult,
  type BrowserAutomationSnapshot,
  type BrowserAutomationSnapshotInput,
  type BrowserAutomationTarget,
  type BrowserAutomationUntrustedValue,
  type BrowserAutomationWaitForInput,
} from '@overdeck/contracts';
import { Schema } from 'effect';

import { click, drag, evaluate, hover, press, scroll, select, setInputFiles, toOperationError, type } from './agent-actions.js';
import * as extra from './agent-actions-extra.js';
import { capTimeout, controlError, type AgentBrowser, type TargetTab } from './agent-browser.js';
import type { BrowserCaller } from './agent-caller.js';
import { insideUploadRoots } from './agent-caller.js';
import { runWithActionEffects } from './agent-effects.js';
import { captureFullPage } from './agent-full-page.js';
import { BrowserAgentError, type PointerReporter } from './agent-refs.js';
import type { AgentSessions } from './agent-sessions.js';
import { MAX_SCREENSHOT_WIDTH, captureViewport, jpegSize, pngSize, saveCapture, shrinkPng, snapshot } from './agent-snapshot.js';
import { answerAgentFileChooser } from './file-chooser.js';
import type { ServerTab } from './host-types.js';

/** Headless pages render at `--force-device-scale-factor=2`. */
const RENDER_SCALE = 2;
const JPEG_QUALITY = 80;
const ANNOTATION_ATTRIBUTE = 'data-overdeck-annotation';

export interface AgentPageOpsDeps {
  readonly browser: AgentBrowser;
  readonly sessions: AgentSessions;
  readonly overdeckHome: () => string;
  readonly realpath?: (path: string) => Promise<string>;
  readonly now?: () => number;
}

const evaluateDenied = () =>
  new BrowserAgentError(
    'browser_evaluate_profile_denied',
    "This tab uses another profile, so page scripts could read its cookies. Run scripts in your own tab (browser_open).",
  );

const asOperationError = (cause: unknown) => toOperationError(controlError(cause));

export class AgentPageOps {
  /** sha256 of the last screenshot per caller and tab (`ifChanged`). */
  private readonly screenshotHashes = new Map<string, string>();

  constructor(private readonly deps: AgentPageOpsDeps) {}

  private callerKey(caller: BrowserCaller, tabId: string) {
    return `${caller.kind === 'agent' ? caller.agentId : 'operator'}\u0000${tabId}`;
  }

  private now() {
    return (this.deps.now ?? Date.now)();
  }

  private takeSnapshot(caller: BrowserCaller, tab: ServerTab, input: BrowserAutomationSnapshotInput): Promise<BrowserAutomationSnapshot> {
    const { tabId: _tabId, ...flags } = input;
    return snapshot({
      page: tab.page,
      cdp: tab.cdp,
      renderScale: RENDER_SCALE,
      flags,
      consoleEntries: tab.consoleEntries ?? [],
      networkEntries: tab.networkEntries ?? [],
      actionTimeline: this.deps.sessions.timeline(caller),
      deltaBaseline: this.deps.sessions.deltaBaseline(caller, tab.tabId),
      save: {
        overdeckHome: this.deps.overdeckHome(),
        agentId: caller.kind === 'agent' ? caller.agentId : 'operator',
        tabId: tab.tabId,
        now: () => this.now(),
      },
    });
  }

  async snapshot(caller: BrowserCaller, input: BrowserAutomationSnapshotInput): Promise<BrowserAutomationSnapshot> {
    const target = await this.deps.browser.resolveTarget(caller, input.tabId);
    try {
      return await this.deps.browser.runRead(target, (tab) => this.takeSnapshot(caller, tab, input));
    } catch (cause) {
      throw asOperationError(cause);
    }
  }

  async screenshot(caller: BrowserCaller, input: BrowserAutomationScreenshotInput): Promise<BrowserAutomationScreenshotResult> {
    const fullPage = input.fullPage === true;
    // PAN-6043 D-15: labels and the unchanged check are viewport features.
    if (fullPage && (input.annotate === true || input.ifChanged === true)) {
      throw new BrowserAgentError('bad_request', 'fullPage cannot be combined with annotate or ifChanged.');
    }
    const target = await this.deps.browser.resolveTarget(caller, input.tabId);
    try {
      return await this.deps.browser.runRead(target, async (tab) => {
        const format = input.format ?? 'png';
        let removeLabels: (() => Promise<void>) | undefined;
        if (input.annotate === true) {
          const tree = String((await this.takeSnapshot(caller, tab, { tabId: target.snapshot.tabId })).accessibilityTree ?? '');
          removeLabels = await drawRefLabels(tab, tree);
        }
        let data: string;
        try {
          data = fullPage
            ? await captureFullPage(tab.cdp, { format, quality: JPEG_QUALITY })
            : format === 'jpeg'
              ? await captureViewport(tab.cdp, { format: 'jpeg', quality: JPEG_QUALITY, maxWidth: MAX_SCREENSHOT_WIDTH })
              : await captureViewport(tab.cdp, { format: 'png' }).then(async (png) => {
                  const scale = Math.min(1, MAX_SCREENSHOT_WIDTH / pngSize(png).width);
                  return scale < 1 ? shrinkPng(tab.cdp, png, scale) : png;
                });
        } finally {
          await removeLabels?.();
        }
        const mimeType = format === 'jpeg' ? ('image/jpeg' as const) : ('image/png' as const);
        const size = format === 'jpeg' ? jpegSize(data) : pngSize(data);
        const key = this.callerKey(caller, target.snapshot.tabId);
        const hash = createHash('sha256').update(data).digest('hex');
        const unchanged = input.ifChanged === true && this.screenshotHashes.get(key) === hash;
        this.screenshotHashes.set(key, hash);
        if (unchanged) return { mimeType, ...size, unchanged: true };
        const screenshotPath =
          input.save === true
            ? await saveCapture({
                overdeckHome: this.deps.overdeckHome(),
                agentId: caller.kind === 'agent' ? caller.agentId : 'operator',
                tabId: target.snapshot.tabId,
                now: this.now(),
                base64: data,
                extension: format,
              })
            : undefined;
        return { mimeType, data, ...size, ...(screenshotPath ? { screenshotPath } : {}), ...(fullPage ? { fullPage: true } : {}) };
      });
    } catch (cause) {
      throw asOperationError(cause);
    }
  }

  /** D-10: every upload path must resolve inside the caller's roots. */
  private async checkUploadPaths(caller: BrowserCaller, paths: readonly string[]): Promise<string[]> {
    const realpath = this.deps.realpath ?? ((path: string) => fsRealpath(path));
    const resolved = await Promise.all(
      paths.map((path) =>
        realpath(path).catch(() => {
          throw new BrowserAgentError('bad_request', `Upload file not found: ${path}`);
        }),
      ),
    );
    if (caller.kind === 'operator') return resolved;
    const roots = await Promise.all(caller.uploadRoots.map((root) => realpath(root).catch(() => root)));
    for (const [index, path] of resolved.entries()) {
      if (!insideUploadRoots(caller, path, roots)) {
        throw new BrowserAgentError(
          'browser_upload_path_denied',
          `You can upload only files inside your workspace or ~/.overdeck/tmp; ${paths[index]} is outside them.`,
        );
      }
    }
    return resolved;
  }

  /** One page action, with its effects. Claims the tab on first use (D-5). */
  async act(caller: BrowserCaller, input: BrowserAutomationActInput): Promise<BrowserAutomationActResult> {
    const { action, tabId, ...fields } = input;
    const decoded = Schema.decodeUnknownOption(BrowserAutomationActInputs[action] as unknown as Schema.Decoder<unknown>)(fields);
    if (decoded._tag === 'None') throw new BrowserAgentError('bad_request', `The ${action} action is missing a field or has an invalid one.`);
    const strict = decoded.value as Record<string, unknown>;
    const paths = action === 'upload' ? await this.checkUploadPaths(caller, strict.paths as string[]) : [];
    const target = await this.deps.browser.resolveTarget(caller, tabId);
    const deadline = capTimeout(strict.timeoutMs as number | undefined) + 6_000;
    try {
      const { result, effects } = await this.deps.browser.runMutation(
        caller,
        target,
        (tab) =>
          this.deps.sessions.recordAction(caller, action, () =>
            runWithActionEffects(
              this.deps.browser.effectsHost(tab, () => this.pageChange(caller, tab)),
              async (step) => {
                step();
                return dispatch(action, strict, tab, this.deps.sessions.pointerFor(tab), paths, caller);
              },
              { expectUrl: strict.expectUrl as string | undefined },
            ),
          ),
        deadline,
      );
      return { ...(result === undefined ? {} : { result }), effects };
    } catch (cause) {
      throw asOperationError(cause);
    }
  }

  /** The page's change against the agent's delta baseline; null on the first reading. */
  private async pageChange(caller: BrowserCaller, tab: ServerTab) {
    const reading = await this.takeSnapshot(caller, tab, { tabId: tab.tabId, delta: true });
    return reading.delta ? { added: [...reading.delta.added], removed: [...reading.delta.removed] } : null;
  }

  async query(caller: BrowserCaller, input: BrowserAutomationQuery): Promise<BrowserAutomationUntrustedValue> {
    const target = await this.deps.browser.resolveTarget(caller, input.tabId);
    try {
      const value = await this.deps.browser.runRead(target, (tab) => extra.query(tab.page, tab.cdp, input));
      return { value, untrusted: true };
    } catch (cause) {
      throw asOperationError(cause);
    }
  }

  async evaluate(caller: BrowserCaller, input: BrowserAutomationEvaluateInput): Promise<BrowserAutomationUntrustedValue> {
    const target = await this.deps.browser.resolveTarget(caller, input.tabId);
    this.denyForeignScript(caller, target);
    try {
      const value = await this.deps.browser.runMutation(caller, target, (tab) =>
        this.deps.sessions.recordAction(caller, 'evaluate', () => evaluate(tab.cdp, input, capTimeout(undefined))),
      );
      return { value, untrusted: true };
    } catch (cause) {
      throw asOperationError(cause);
    }
  }

  async wait(caller: BrowserCaller, input: BrowserAutomationWaitForInput): Promise<{ readonly ok: true }> {
    const target = await this.deps.browser.resolveTarget(caller, input.tabId);
    const conditions = { ...input, timeoutMs: capTimeout(input.timeoutMs) };
    try {
      if (input.fn !== undefined) {
        this.denyForeignScript(caller, target);
        await this.deps.browser.runMutation(caller, target, (tab) => extra.waitForConditions(tab.page, conditions), conditions.timeoutMs + 1_000);
      } else {
        await this.deps.browser.runRead(target, (tab) => extra.waitForConditions(tab.page, conditions));
      }
      return { ok: true };
    } catch (cause) {
      throw asOperationError(cause);
    }
  }

  private denyForeignScript(caller: BrowserCaller, target: TargetTab) {
    if (caller.kind === 'agent' && target.foreignProfile) throw evaluateDenied();
  }
}

type Fields = Record<string, unknown>;
const t = (fields: Fields) => fields.target as BrowserAutomationTarget;

async function dispatch(
  action: BrowserAutomationActInput['action'],
  fields: Fields,
  tab: ServerTab,
  pointer: PointerReporter,
  paths: readonly string[],
  caller: BrowserCaller,
): Promise<unknown> {
  const page = tab.page;
  const input = fields as never;
  switch (action) {
    case 'click':
      await click(page, input, pointer);
      return undefined;
    case 'dblclick':
      await extra.dblclick(page, input, pointer);
      return undefined;
    case 'type':
      return type(page, input);
    case 'fill':
      return extra.fill(page, input);
    case 'insertText':
      return extra.insertText(page, input);
    case 'clear':
      return extra.clear(page, input);
    case 'selectAll':
      return extra.selectAll(page, input);
    case 'hover':
      return hover(page, input, pointer);
    case 'focus':
      return extra.focus(page, input);
    case 'check':
      return extra.check(page, input);
    case 'uncheck':
      return extra.uncheck(page, input);
    case 'select':
      return select(page, input);
    case 'drag':
      return drag(page, input, pointer);
    case 'upload': {
      if (await setInputFiles(page, { ...(fields as { target?: BrowserAutomationTarget; timeoutMs?: number }), paths })) return undefined;
      const agentId = caller.kind === 'agent' ? caller.agentId : null;
      if (agentId && (await answerAgentFileChooser(tab, agentId, paths))) return undefined;
      throw new BrowserAgentError('bad_request', 'No file picker is open. Click the upload button first, or pass the file input as target.');
    }
    case 'press':
      return press(page, input);
    case 'scroll':
      return scroll(page, input);
    case 'scrollIntoView':
      return extra.scrollTargetIntoView(page, { target: t(fields) });
    case 'highlight':
      return extra.highlight(page, input);
    case 'mouseMove':
      return extra.mouseMove(page, input, pointer);
    case 'mouseDown':
      return extra.mouseDown(page, input, pointer);
    case 'mouseUp':
      return extra.mouseUp(page, input, pointer);
    case 'wheel':
      return extra.wheel(page, input, pointer);
  }
}

/** Draws each ref's label at its box for an annotated screenshot; the returned function removes them. */
async function drawRefLabels(tab: ServerTab, tree: string): Promise<() => Promise<void>> {
  const labels = [...tree.matchAll(/\[ref=([^\]]+)\][^\n]*?\[box=(-?\d+),(-?\d+),(\d+),(\d+)\]/g)].map((match) => ({
    ref: match[1]!,
    x: Number(match[2]),
    y: Number(match[3]),
  }));
  await tab.page.evaluate(
    ({ items, attribute }) => {
      const doc = (globalThis as unknown as { document: { body: { appendChild(node: unknown): void }; createElement(tag: string): { setAttribute(n: string, v: string): void; textContent: string; style: Record<string, string> } } }).document;
      for (const item of items) {
        const label = doc.createElement('div');
        label.setAttribute(attribute, '');
        label.textContent = item.ref;
        Object.assign(label.style, {
          position: 'fixed',
          left: `${item.x}px`,
          top: `${item.y}px`,
          zIndex: '2147483647',
          background: '#3b82f6',
          color: '#fff',
          font: '10px monospace',
          padding: '0 2px',
          pointerEvents: 'none',
        });
        doc.body.appendChild(label);
      }
    },
    { items: labels, attribute: ANNOTATION_ATTRIBUTE },
  );
  return async () => {
    await tab.page
      .evaluate((attribute) => {
        const doc = (globalThis as unknown as { document: { querySelectorAll(s: string): ArrayLike<{ remove(): void }> } }).document;
        for (const node of Array.from(doc.querySelectorAll(`[${attribute}]`))) node.remove();
      }, ANNOTATION_ATTRIBUTE)
      .catch(() => undefined);
  };
}
