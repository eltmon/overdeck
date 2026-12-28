/**
 * `pan browser` agent verbs (PAN-6042 D-21, §5.9; Orca ORCA-21 names): drive the server browser
 * tab the operator sees, through `/api/browser/agent/*`. Inside an agent the call carries the
 * agent's identity (its token, or `x-overdeck-browser-agent` from `OVERDECK_AGENT_ID`), so the
 * current tab, scope and control rules apply; from the operator's shell pass `--tab`.
 *
 * Every page verb takes `--tab <id>`; mutating verbs take `--expect-url <url>`; all take
 * `--json`. `fill --value-stdin` and `eval --stdin` read the value from stdin, so a secret never
 * appears in argv. `sign-in` asks the operator to sign in, in their own browser (`--url`, PAN-7838) or on your tab (`--browser overdeck`, PAN-7797). `annotations` (PAN-6041) reads the operator's unsent Design Mode notes.
 */
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { Command } from 'commander';

import { browserRequest } from './browser-request.js';

type Json = Record<string, unknown>;


interface PageFlags {
  readonly tab?: string;
  readonly json?: boolean;
}
interface StepFlags extends PageFlags {
  readonly expectUrl?: string;
  readonly timeout?: string;
}
interface TargetFlags {
  readonly element?: string;
  readonly selector?: string;
}

const agentPath = (verb: string) => `/api/browser/agent/${verb}`;

/** `--element <ref>` or `--selector <css|xpath=...>`; undefined when neither is given. */
export function targetFromFlags(flags: TargetFlags): Json | undefined {
  if (flags.element !== undefined) return { ref: flags.element };
  if (flags.selector !== undefined) return { selector: flags.selector };
  return undefined;
}

const intOption = (value: string | undefined): number | undefined => {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};

function stepFields(flags: StepFlags): Json {
  return {
    ...(flags.tab === undefined ? {} : { tabId: flags.tab }),
    ...(flags.expectUrl === undefined ? {} : { expectUrl: flags.expectUrl }),
    ...(flags.timeout === undefined ? {} : { timeoutMs: intOption(flags.timeout) }),
  };
}

/** Reads all of stdin (for `--value-stdin` and `--stdin`). */
export async function readStdin(stream: NodeJS.ReadableStream = process.stdin): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer));
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
}

function effectsLine(effects: Json | undefined): string {
  if (!effects) return 'Done.';
  const parts: string[] = [];
  const url = effects.url as { to?: string } | undefined;
  if (url?.to) parts.push(`now at ${url.to}`);
  const newTabs = effects.newTabs as Array<{ tabId?: string; url: string }> | undefined;
  if (newTabs?.length) parts.push(`opened ${newTabs.map((tab) => tab.tabId ?? tab.url).join(', ')}`);
  const dialog = effects.dialog as { type: string; message: string } | null | undefined;
  if (dialog) parts.push(`${dialog.type} dialog: ${dialog.message}`);
  if (effects.fileChooser) parts.push('a file picker is open (pan browser upload <paths>)');
  const errors = effects.consoleErrors as string[] | undefined;
  if (errors?.length) parts.push(`console errors: ${errors.join(' | ')}`);
  if (effects.loading) parts.push('still loading');
  return parts.length ? `Done; ${parts.join('; ')}.` : 'Done.';
}

/** POST a verb and print the answer: JSON with --json, else `describe(body)`. */
async function post(
  verb: string,
  body: Json,
  json: boolean | undefined,
  describe: (body: Json) => string = (answer) => effectsLine(answer.effects as Json | undefined),
): Promise<void> {
  const answer = await browserRequest(agentPath(verb), { method: 'POST', body });
  if (!answer) return;
  const value = (answer.body ?? {}) as Json;
  console.log(json ? JSON.stringify(value, null, 2) : describe(value));
}

/** PAN-6047 WI-22: `pan browser open --port <n> [--path <p>] [--https]` opens a port of your environment. */
export function openEnvironmentPort(flags: { readonly port: string; readonly path?: string; readonly https?: boolean; readonly json?: boolean }) {
  const port = Number(flags.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error('--port must be a whole number from 1 to 65535.');
    process.exitCode = 1;
    return Promise.resolve();
  }
  const target = { kind: 'environment-port', port, ...(flags.https ? { protocol: 'https' } : {}), ...(flags.path ? { path: flags.path } : {}) };
  return post('open', { target }, flags.json, statusSummary);
}

/** One `browser_act` action. */
export function act(action: string, fields: Json, flags: StepFlags) {
  return post('act', { action, ...stepFields(flags), ...fields }, flags.json);
}

function addTargetOptions(command: Command): Command {
  return command.option('--element <ref>', 'A ref from `pan browser snapshot`').option('--selector <selector>', 'A CSS selector, or xpath=//...');
}

function addStepOptions(command: Command): Command {
  return command
    .option('--tab <tabId>', 'The tab (default: your current tab)')
    .option('--expect-url <url>', 'Refuse unless the tab is at exactly this URL')
    .option('--timeout <ms>', 'Milliseconds to wait, at most 50000')
    .option('--json', 'Print the answer as JSON');
}

const pageOptions = (command: Command) => command.option('--tab <tabId>', 'The tab (default: your current tab)').option('--json', 'Print the answer as JSON');

/** `back`, `forward` and `reload` without a tab id act on the agent's current tab. */
export function agentHistory(action: 'back' | 'forward' | 'reload', flags: StepFlags = {}) {
  return post('navigate', { action, ...stepFields(flags) }, flags.json, (answer) => `${(answer.url as string | undefined) ?? ''} ${effectsLine(answer.effects as Json | undefined)}`.trim());
}

function tabSummary(tab: Json): string {
  const agent = tab.agent as { label?: string } | null | undefined;
  return `${String(tab.tabId)}  ${tab.visible ? 'shown' : 'unwatched'}${agent?.label ? `  driven by ${agent.label}` : ''}  ${String(tab.url ?? 'about:blank')}${tab.title ? `  ${String(tab.title)}` : ''}`;
}

function statusSummary(status: Json): string {
  if (status.tabId === null) return 'No browser tab is open for you. Run `pan browser tab create <url>`.';
  const control = status.control as { owner?: string; agent?: { label?: string } | null } | undefined;
  const who = control?.owner === 'human' ? 'a person controls it' : control?.owner === 'agent' ? `${control.agent?.label ?? 'an agent'} drives it` : 'nobody drives it';
  const dialog = status.dialog as { type: string; message: string } | null | undefined;
  return [`${String(status.tabId)}  ${String(status.url ?? '')}  (${who})`, ...(dialog ? [`Dialog (${dialog.type}): ${dialog.message}`] : [])].join('\n');
}

/** `pan browser annotations` (PAN-6041): each tab's notes as markdown, a blank line between tabs. */
export async function showAnnotations(flags: PageFlags): Promise<void> {
  const answer = await browserRequest(`${agentPath('notes')}${flags.tab ? `?tabId=${encodeURIComponent(flags.tab)}` : ''}`, { method: 'GET' });
  if (!answer) return;
  if (flags.json) {
    console.log(JSON.stringify(answer.body, null, 2));
    return;
  }
  const tabs = ((answer.body as Json).tabs ?? []) as Array<{ url?: string; notes?: unknown[]; markdown?: string }>;
  const withNotes = tabs.filter((entry) => (entry.notes?.length ?? 0) > 0);
  if (withNotes.length === 0) {
    console.log(flags.tab ? `No unsent notes on ${tabs[0]?.url || flags.tab}.` : 'No unsent notes in your browser tabs.');
    return;
  }
  console.log(withNotes.map((entry) => entry.markdown ?? '').join('\n\n'));
}

export function registerBrowserAgentCommands(browser: Command): void {
  addStepOptions(browser.command('goto <url>').description('Load a URL in your current tab'))
    .option('--readiness <load|domContentLoaded|none>', "Wait for 'load' (default), 'domContentLoaded' or nothing")
    .action((url: string, flags: StepFlags & { readiness?: string }) =>
      post('navigate', { action: 'goto', url, ...stepFields(flags), ...(flags.readiness ? { readiness: flags.readiness } : {}) }, flags.json),
    );

  pageOptions(browser.command('snapshot').description('Read the page: an accessibility tree with refs, visible text and diagnostics'))
    .option('--interactive', 'Only interactive elements')
    .option('--compact', 'Drop unnamed structural lines')
    .option('--depth <n>', 'Tree depth')
    .option('--selector <selector>', 'Only this subtree')
    .option('--urls', 'Keep link URLs')
    .option('--delta', 'Only what changed since your last --delta snapshot')
    .option('--image', 'Include a screenshot')
    .option('--save', 'Save the screenshot under ~/.overdeck/tmp/browser-captures')
    .action((flags: PageFlags & { interactive?: boolean; compact?: boolean; depth?: string; selector?: string; urls?: boolean; delta?: boolean; image?: boolean; save?: boolean }) =>
      post(
        'snapshot',
        {
          ...(flags.tab ? { tabId: flags.tab } : {}),
          ...(flags.interactive ? { interactive: true } : {}),
          ...(flags.compact ? { compact: true } : {}),
          ...(flags.depth ? { depth: intOption(flags.depth) } : {}),
          ...(flags.selector ? { selector: flags.selector } : {}),
          ...(flags.urls ? { urls: true } : {}),
          ...(flags.delta ? { delta: true } : {}),
          ...(flags.image ? { includeImage: true } : {}),
          ...(flags.save ? { save: true } : {}),
        },
        flags.json,
        (answer) => {
          const delta = answer.delta as { added: string[]; removed: string[] } | undefined;
          const tree = delta ? [...delta.added.map((line) => `+ ${line}`), ...delta.removed.map((line) => `- ${line}`)].join('\n') || '(no change)' : String(answer.accessibilityTree ?? '');
          return [`${String(answer.url)}  ${String(answer.title)}`, tree, ...(answer.screenshotPath ? [`Screenshot: ${String(answer.screenshotPath)}`] : [])].join('\n');
        },
      ),
    );

  pageOptions(browser.command('screenshot').description('Save a screenshot of the visible page'))
    .option('--format <png|jpeg>', 'Image format (default png)')
    .option('--annotate', 'Draw snapshot refs on it')
    .option('--if-changed', 'Write nothing when the page looks the same as last time')
    .option('--out <file>', 'Where to write it (default ./browser-<tabId>-<epoch ms>.<ext>)')
    .action(async (flags: PageFlags & { format?: string; annotate?: boolean; ifChanged?: boolean; out?: string }) => {
      const answer = await browserRequest(agentPath('screenshot'), {
        method: 'POST',
        body: {
          ...(flags.tab ? { tabId: flags.tab } : {}),
          ...(flags.format ? { format: flags.format } : {}),
          ...(flags.annotate ? { annotate: true } : {}),
          ...(flags.ifChanged ? { ifChanged: true } : {}),
        },
      });
      if (!answer) return;
      const body = answer.body as Json;
      if (body.unchanged) {
        console.log(flags.json ? JSON.stringify(body, null, 2) : 'Unchanged since the last screenshot.');
        return;
      }
      const extension = body.mimeType === 'image/jpeg' ? 'jpg' : 'png';
      const out = path.resolve(flags.out ?? `browser-${flags.tab ?? 'current'}-${Date.now()}.${extension}`);
      await writeFile(out, Buffer.from(String(body.data), 'base64'));
      const { data: _data, ...rest } = body;
      console.log(flags.json ? JSON.stringify({ ...rest, path: out }, null, 2) : out);
    });

  addStepOptions(addTargetOptions(browser.command('click').description('Click an element (or --x --y)')))
    .option('--x <x>', 'Page x').option('--y <y>', 'Page y')
    .option('--button <left|right|middle>', 'Mouse button')
    .option('--count <n>', 'Click count (2 double, 3 triple)')
    .action((flags: StepFlags & TargetFlags & { x?: string; y?: string; button?: string; count?: string }) =>
      act('click', {
        target: targetFromFlags(flags) ?? { x: intOption(flags.x), y: intOption(flags.y) },
        ...(flags.button ? { button: flags.button } : {}),
        ...(flags.count ? { clickCount: intOption(flags.count) } : {}),
      }, flags),
    );

  addStepOptions(addTargetOptions(browser.command('dblclick').description('Double-click an element'))).action((flags: StepFlags & TargetFlags) => act('dblclick', { target: targetFromFlags(flags) }, flags));

  addStepOptions(addTargetOptions(browser.command('fill [value]').description('Replace a field\'s value (use --value-stdin for secrets)')))
    .option('--value-stdin', 'Read the value from stdin')
    .action(async (value: string | undefined, flags: StepFlags & TargetFlags & { valueStdin?: boolean }) =>
      act('fill', { target: targetFromFlags(flags), value: flags.valueStdin ? await readStdin() : (value ?? '') }, flags),
    );

  addStepOptions(addTargetOptions(browser.command('type <text>').description('Type text with key events into a field or the focused element')))
    .option('--clear', 'Clear the field first')
    .action((text: string, flags: StepFlags & TargetFlags & { clear?: boolean }) =>
      act('type', { text, ...(targetFromFlags(flags) ? { target: targetFromFlags(flags) } : {}), ...(flags.clear ? { clear: true } : {}) }, flags),
    );

  addStepOptions(addTargetOptions(browser.command('inserttext <text>').description('Insert text without key events'))).action((text: string, flags: StepFlags & TargetFlags) =>
    act('insertText', { text, ...(targetFromFlags(flags) ? { target: targetFromFlags(flags) } : {}) }, flags),
  );

  addStepOptions(addTargetOptions(browser.command('select <values...>').description('Choose options in a <select>'))).action((values: string[], flags: StepFlags & TargetFlags) =>
    act('select', { target: targetFromFlags(flags), values }, flags),
  );

  for (const [verb, action, description] of [
    ['check', 'check', 'Check a checkbox or radio'],
    ['uncheck', 'uncheck', 'Uncheck a checkbox'],
    ['focus', 'focus', 'Focus an element'],
    ['clear', 'clear', "Clear a field's value"],
    ['hover', 'hover', 'Move the pointer over an element'],
    ['scrollintoview', 'scrollIntoView', 'Scroll an element into view'],
    ['highlight', 'highlight', 'Outline an element for 2 s so a person sees it'],
  ] as const) {
    addStepOptions(addTargetOptions(browser.command(verb).description(description))).action((flags: StepFlags & TargetFlags) => act(action, { target: targetFromFlags(flags) }, flags));
  }

  addStepOptions(addTargetOptions(browser.command('select-all').description('Select all text in a field or the page'))).action((flags: StepFlags & TargetFlags) =>
    act('selectAll', targetFromFlags(flags) ? { target: targetFromFlags(flags) } : {}, flags),
  );

  addStepOptions(browser.command('keypress <key>').description('Press a key, such as Enter or Control+A'))
    .option('--modifiers <list>', 'Comma-separated: Alt, Control, Meta, Shift')
    .action((key: string, flags: StepFlags & { modifiers?: string }) =>
      act('press', { key, ...(flags.modifiers ? { modifiers: flags.modifiers.split(',').map((item) => item.trim()) } : {}) }, flags),
    );

  addStepOptions(addTargetOptions(browser.command('drag').description('Drag an element onto another')))
    .option('--to-element <ref>', 'Drop target ref')
    .option('--to-selector <selector>', 'Drop target selector')
    .action((flags: StepFlags & TargetFlags & { toElement?: string; toSelector?: string }) =>
      act('drag', { source: targetFromFlags(flags), target: targetFromFlags({ element: flags.toElement, selector: flags.toSelector }) }, flags),
    );

  addStepOptions(addTargetOptions(browser.command('upload <paths...>').description('Upload files to an <input type=file>, or answer the open file picker'))).action(
    (paths: string[], flags: StepFlags & TargetFlags) =>
      act('upload', { paths: paths.map((file) => path.resolve(file)), ...(targetFromFlags(flags) ? { target: targetFromFlags(flags) } : {}) }, flags),
  );

  addStepOptions(addTargetOptions(browser.command('scroll').description('Scroll the page or an element')))
    .option('--dx <px>', 'Horizontal pixels')
    .option('--dy <px>', 'Vertical pixels')
    .action((flags: StepFlags & TargetFlags & { dx?: string; dy?: string }) =>
      act('scroll', {
        ...(targetFromFlags(flags) ? { target: targetFromFlags(flags) } : {}),
        ...(flags.dx ? { deltaX: intOption(flags.dx) } : {}),
        ...(flags.dy ? { deltaY: intOption(flags.dy) } : {}),
      }, flags),
    );

  addStepOptions(browser.command('mouse <move|down|up|wheel|click>').description('Raw mouse input at a page point'))
    .requiredOption('--x <x>', 'Page x')
    .requiredOption('--y <y>', 'Page y')
    .option('--dx <px>', 'wheel: horizontal pixels')
    .option('--dy <px>', 'wheel: vertical pixels')
    .option('--button <left|right|middle>', 'Mouse button')
    .action((kind: string, flags: StepFlags & { x: string; y: string; dx?: string; dy?: string; button?: string }) => {
      const target = { x: intOption(flags.x), y: intOption(flags.y) };
      const button = flags.button ? { button: flags.button } : {};
      if (kind === 'click') return act('click', { target, ...button }, flags);
      if (kind === 'wheel') return act('wheel', { target, ...(flags.dx ? { deltaX: intOption(flags.dx) } : {}), ...(flags.dy ? { deltaY: intOption(flags.dy) } : {}) }, flags);
      const action = { move: 'mouseMove', down: 'mouseDown', up: 'mouseUp' }[kind];
      if (!action) {
        console.error('mouse takes move, down, up, wheel or click.');
        process.exitCode = 1;
        return;
      }
      return act(action, { target, ...(kind === 'move' ? {} : button) }, flags);
    });

  addStepOptions(browser.command('find').description('Act on an element found by role, text, label, placeholder, alt, title or testid'))
    .requiredOption('--locator <by>', 'role, text, label, placeholder, alt, title or testid')
    .requiredOption('--value <value>', 'The role or text to match')
    .option('--name <name>', 'role: the accessible name')
    .option('--exact', 'Match exactly')
    .option('--action <action>', 'click (default), hover, focus, check, fill, ...', 'click')
    .option('--text <text>', 'fill/type: the text')
    .action((flags: StepFlags & { locator: string; value: string; name?: string; exact?: boolean; action: string; text?: string }) => {
      const target = { find: { by: flags.locator, value: flags.value, ...(flags.name ? { name: flags.name } : {}), ...(flags.exact ? { exact: true } : {}) } };
      const text = flags.text === undefined ? {} : flags.action === 'fill' ? { value: flags.text } : { text: flags.text };
      return act(flags.action, { target, ...text }, flags);
    });

  for (const [verb, kinds] of [
    ['get', 'text|html|value|url|title|count|box'],
    ['is', 'visible|enabled|checked'],
  ] as const) {
    pageOptions(addTargetOptions(browser.command(`${verb} <${kinds}>`).description(verb === 'get' ? 'Read one thing from the page or an element' : 'Check an element state'))).action(
      (what: string, flags: PageFlags & TargetFlags) =>
        post('query', { what, ...(flags.tab ? { tabId: flags.tab } : {}), ...(targetFromFlags(flags) ? { target: targetFromFlags(flags) } : {}) }, flags.json, (answer) =>
          typeof answer.value === 'string' ? answer.value : JSON.stringify(answer.value),
        ),
    );
  }

  addStepOptions(browser.command('eval [expression]').description('Run JavaScript in the page (use --stdin for long scripts)'))
    .option('--stdin', 'Read the expression from stdin')
    .action(async (expression: string | undefined, flags: StepFlags & { stdin?: boolean }) =>
      post('evaluate', { expression: flags.stdin ? await readStdin() : (expression ?? ''), ...(flags.tab ? { tabId: flags.tab } : {}) }, flags.json, (answer) =>
        JSON.stringify(answer.value, null, 2),
      ),
    );

  pageOptions(addTargetOptions(browser.command('wait').description('Wait until every condition holds')))
    .option('--state <visible|hidden>', 'The target state')
    .option('--text <text>', 'Text on the page')
    .option('--url <url>', 'A URL glob with *, or a substring')
    .option('--load <load|domcontentloaded|networkidle>', 'A load state')
    .option('--fn <expression>', 'A JavaScript condition')
    .option('--timeout <ms>', 'Milliseconds, at most 50000')
    .action((flags: PageFlags & TargetFlags & { state?: string; text?: string; url?: string; load?: string; fn?: string; timeout?: string }) =>
      post(
        'wait',
        {
          ...(flags.tab ? { tabId: flags.tab } : {}),
          ...(targetFromFlags(flags) ? { target: targetFromFlags(flags) } : {}),
          ...(flags.state ? { state: flags.state } : {}),
          ...(flags.text ? { text: flags.text } : {}),
          ...(flags.url ? { url: flags.url } : {}),
          ...(flags.load ? { load: flags.load } : {}),
          ...(flags.fn ? { fn: flags.fn } : {}),
          ...(flags.timeout ? { timeoutMs: intOption(flags.timeout) } : {}),
        },
        flags.json,
        () => 'Done.',
      ),
    );

  pageOptions(browser.command('dialog <accept|dismiss>').description('Answer the pending dialog'))
    .option('--text <text>', 'prompt: the answer')
    .action((choice: string, flags: PageFlags & { text?: string }) =>
      post('dialog', { accept: choice === 'accept', ...(flags.text ? { promptText: flags.text } : {}), ...(flags.tab ? { tabId: flags.tab } : {}) }, flags.json, statusSummary),
    );

  pageOptions(browser.command('resize [mode]').description('Size the viewport: `resize fill`, `resize --width --height`, or `resize --preset <name> [--landscape]`'))
    .option('--width <px>', 'Freeform width')
    .option('--height <px>', 'Freeform height')
    .option('--preset <name>', 'A device preset, such as iphone-se or pixel-7')
    .option('--landscape', 'Preset in landscape')
    .action((mode: string | undefined, flags: PageFlags & { width?: string; height?: string; preset?: string; landscape?: boolean }) => {
      const body: Json = flags.preset
        ? { mode: 'preset', preset: flags.preset, orientation: flags.landscape ? 'landscape' : 'portrait' }
        : flags.width || flags.height
          ? { mode: 'freeform', width: intOption(flags.width), height: intOption(flags.height) }
          : { mode: mode ?? 'fill' };
      return post('resize', { ...body, ...(flags.tab ? { tabId: flags.tab } : {}) }, flags.json, (answer) => {
        const viewport = answer.viewport as { width: number; height: number } | undefined;
        return viewport ? `Viewport ${viewport.width}×${viewport.height}.` : 'Done.';
      });
    });

  pageOptions(browser.command('appearance <dark|light|system>').description('Emulate a color scheme')).action((colorScheme: string, flags: PageFlags) =>
    post('appearance', { colorScheme, ...(flags.tab ? { tabId: flags.tab } : {}) }, flags.json, () => `Appearance ${colorScheme}.`),
  );

  pageOptions(browser.command('sign-in').description('Ask the operator to sign in, in their own browser (--url) or on your tab (--browser overdeck); Overdeck sends you the result'))
    .requiredOption('--site <name>', 'The name of the site, such as Slack')
    .requiredOption('--reason <text>', 'What you need the sign-in for')
    .option('--url <address>', 'The public address of the sign-in page; it opens in their own browser')
    .option('--browser <own|overdeck>', 'Where they sign in: their own browser (default), or the page in your tab')
    .option('--why <text>', "With --browser overdeck: why the session must be in Overdeck's browser")
    .option('--done-url <url>', 'With --browser overdeck: the address the site shows once signed in, when it is on another site')
    .action((flags: PageFlags & { site: string; reason: string; url?: string; browser?: string; why?: string; doneUrl?: string }) =>
      post(
        'sign-in',
        {
          site: flags.site,
          reason: flags.reason,
          ...(flags.url ? { url: flags.url } : {}),
          ...(flags.browser ? { browser: flags.browser } : {}),
          ...(flags.why ? { why: flags.why } : {}),
          ...(flags.tab ? { tabId: flags.tab } : {}),
          ...(flags.doneUrl ? { doneUrl: flags.doneUrl } : {}),
        },
        flags.json,
        (answer) => String(answer.message ?? ''),
      ),
    );

  browser
    .command('annotations')
    .description('Read the Design Mode notes on a tab that the operator has not sent yet')
    .option('--tab <tabId>', 'One tab (default: every tab you can reach that has notes)')
    .option('--json', 'Print the answer as JSON')
    .action((flags: PageFlags) => showAnnotations(flags));

  const tab = browser.command('tab').description('Your browser tabs: list, show, current, create, switch, close, release');
  tab.command('list').option('--json', 'Print as JSON').description('List the tabs you can reach').action(async (flags: { json?: boolean }) => {
    const answer = await browserRequest(agentPath('tabs'), { method: 'GET' });
    if (!answer) return;
    const tabs = answer.body as Json[];
    if (flags.json) console.log(JSON.stringify(tabs, null, 2));
    else console.log(tabs.length ? tabs.map(tabSummary).join('\n') : 'No browser tabs.');
  });
  const showStatus = async (tabId: string | undefined, json: boolean | undefined) => {
    const answer = await browserRequest(`${agentPath('status')}${tabId ? `?tabId=${encodeURIComponent(tabId)}` : ''}`, { method: 'GET' });
    if (answer) console.log(json ? JSON.stringify(answer.body, null, 2) : statusSummary(answer.body as Json));
  };
  tab.command('current').option('--json', 'Print as JSON').description('Show the tab your calls act on').action((flags: { json?: boolean }) => showStatus(undefined, flags.json));
  tab.command('show <tabId>').option('--json', 'Print as JSON').description('Show one tab').action((tabId: string, flags: { json?: boolean }) => showStatus(tabId, flags.json));
  tab
    .command('create [url]')
    .description('Open a new tab of your own')
    .option('--no-show', 'Keep it out of the dashboard')
    .option('--json', 'Print as JSON')
    .action((url: string | undefined, flags: { show?: boolean; json?: boolean }) =>
      post('open', { reuse: false, ...(url ? { url } : {}), ...(flags.show === false ? { show: false } : {}) }, flags.json, statusSummary),
    );
  tab
    .command('switch <tabId>')
    .description('Make a tab your current tab')
    .option('--show', 'Also show it in the dashboard')
    .option('--json', 'Print as JSON')
    .action((tabId: string, flags: { show?: boolean; json?: boolean }) => post('open', { tabId, ...(flags.show ? { show: true } : {}) }, flags.json, statusSummary));
  for (const [verb, description] of [
    ['close', 'Close a tab you opened or drive'],
    ['release', 'Give a tab back to people and other agents'],
  ] as const) {
    tab.command(`${verb} [tabId]`).description(description).action(async (tabId: string | undefined) => {
      const answer = await browserRequest(agentPath(verb), { method: 'POST', body: tabId ? { tabId } : {} });
      if (answer) console.log(verb === 'close' ? 'Closed.' : 'Released.');
    });
  }

  browser
    .command('agent-access [state]')
    .description('Show or set agent browser use: on|off, --project <key> on|off|default, --private-network loopback|all|none')
    .option('--project <key>', 'A per-project override')
    .option('--private-network <value>', 'loopback, all or none')
    .option('--json', 'Print as JSON')
    .action(async (state: string | undefined, flags: { project?: string; privateNetwork?: string; json?: boolean }) => {
      const body: Json = {};
      if (flags.project !== undefined) {
        if (state !== 'on' && state !== 'off' && state !== 'default') {
          console.error('With --project give on, off or default.');
          process.exitCode = 1;
          return;
        }
        body.projects = { [flags.project]: state === 'default' ? null : state === 'on' };
      } else if (state !== undefined) {
        if (state !== 'on' && state !== 'off') {
          console.error('Give on or off.');
          process.exitCode = 1;
          return;
        }
        body.enabled = state === 'on';
      }
      if (flags.privateNetwork !== undefined) body.privateNetwork = flags.privateNetwork;
      const answer = await browserRequest('/api/browser/agent-access', Object.keys(body).length ? { method: 'PUT', body } : { method: 'GET' });
      if (!answer) return;
      const settings = answer.body as Json;
      if (flags.json) {
        console.log(JSON.stringify(settings, null, 2));
        return;
      }
      const projects = Object.entries((settings.projects ?? {}) as Record<string, boolean>).map(([key, on]) => `${key}=${on ? 'on' : 'off'}`);
      const policy = settings.policy as { organization?: string; lockedAgentAccess?: boolean | null; invalid?: string | null } | null;
      console.log(`Agents may use the browser: ${settings.enabled ? 'on' : 'off'}${projects.length ? ` (overrides: ${projects.join(', ')})` : ''}; private network: ${String(settings.privateNetwork)}`);
      if (policy?.invalid) console.log(`Managed policy is invalid: ${policy.invalid}`);
      else if (policy?.lockedAgentAccess !== null && policy?.lockedAgentAccess !== undefined) console.log(`Set by ${policy.organization}.`);
    });
}
