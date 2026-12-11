/**
 * `pan browser` observe and environment verbs (PAN-6043, P7 of the browser epic PAN-6035, PRD
 * §5.13): console, network, HAR capture, request intercept, offline/headers/sign-in/media,
 * device and viewport, geolocation, cookies, web storage, clipboard, PDF, full-page screenshots,
 * downloads and recordings, through the `/api/browser/agent/*` observe routes. Inside an agent
 * the call carries the agent's identity, as with every P6 verb; from the operator's shell pass
 * `--tab`.
 *
 * Every verb takes `--tab <id>` and `--json`. A password (`set credentials --pass-stdin`), a
 * storage value (`--value-stdin`) and clipboard text (`--stdin`) can come from stdin, so a secret
 * never appears in argv. `set device` and `viewport` use P6's resize route; `--scale` and
 * `--mobile` are refused (D-9): the host renders every tab at scale 2 and owns the mobile flag.
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { Command } from 'commander';

import { readStdin } from './browser-agent.js';
import { browserRequest } from './browser-request.js';

type Json = Record<string, unknown>;

interface Flags {
  readonly tab?: string;
  readonly json?: boolean;
}

export const SCALE_MOBILE_REFUSAL = '--scale and --mobile are not supported: use a Phone or Tablet preset (pan browser set device <preset>).';

const agentPath = (verb: string) => `/api/browser/agent/${verb}`;
const tabField = (flags: Flags): Json => (flags.tab === undefined ? {} : { tabId: flags.tab });
const num = (value: string | undefined): number | undefined => {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};
const defined = (fields: Json): Json => Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
const list = (value: string | undefined) => (value === undefined ? undefined : value.split(',').map((part) => part.trim()).filter((part) => part !== ''));

/** POST a route and print the answer: JSON with --json, else `describe(answer)`. */
async function send(verb: string, body: Json, flags: Flags, describe: (answer: Json) => string = (answer) => JSON.stringify(answer, null, 2)): Promise<void> {
  const answer = await browserRequest(agentPath(verb), { method: 'POST', body: { ...tabField(flags), ...body } });
  if (!answer) return;
  const value = (answer.body ?? {}) as Json;
  console.log(flags.json ? JSON.stringify(value, null, 2) : describe(value));
}

const pageOptions = (command: Command) => command.option('--tab <tabId>', 'The tab (default: your current tab)').option('--json', 'Print the answer as JSON');

const fileAnswer = (answer: Json) => String(answer.path ?? 'Done.');

function entriesText(answer: Json, line: (entry: Json) => string): string {
  const entries = (answer.entries ?? []) as Json[];
  const lines = entries.map(line);
  if (answer.truncated) lines.unshift(`(${entries.length} of ${String(answer.total)}; older ones left out)`);
  lines.push(`now: ${String(answer.now)}`);
  return lines.join('\n');
}

/** `--header name:value` (repeatable). */
const collectHeader = (value: string, previous: Record<string, string> = {}) => {
  const at = value.indexOf(':');
  if (at <= 0) throw new Error(`--header needs name:value, got ${value}`);
  return { ...previous, [value.slice(0, at).trim()]: value.slice(at + 1).trim() };
};

function registerSetCommands(browser: Command): void {
  const set = browser.command('set').description("Change this tab's environment: offline, headers, sign-in, media, device");

  pageOptions(set.command('offline').description('Take the tab offline (or back online with --state off)'))
    .option('--state <on|off>', 'Default on')
    .action((flags: Flags & { state?: string }) => send('emulate', { offline: flags.state !== 'off' }, flags, () => `Offline ${flags.state === 'off' ? 'off' : 'on'}.`));

  pageOptions(set.command('headers').description('Send extra request headers (a JSON object; {} clears them)'))
    .requiredOption('--headers <json>', 'For example {"X-Test":"1"}')
    .action((flags: Flags & { headers: string }) => send('emulate', { headers: JSON.parse(flags.headers) as Json }, flags, () => 'Headers set.'));

  pageOptions(set.command('credentials').description('Answer HTTP sign-in prompts from one origin; the password comes from stdin'))
    .option('--user <username>', 'The user name')
    .option('--pass-stdin', 'Read the password from stdin')
    .option('--origin <origin>', "Default: the tab's page origin")
    .option('--clear', 'Remove the credentials')
    .action(async (flags: Flags & { user?: string; passStdin?: boolean; origin?: string; clear?: boolean }) => {
      if (flags.clear) return send('emulate', { credentials: null }, flags, () => 'Credentials cleared.');
      if (flags.user === undefined || !flags.passStdin) {
        console.error('Pass --user <username> and --pass-stdin (the password on stdin), or --clear.');
        process.exitCode = 2;
        return;
      }
      const password = await readStdin();
      return send('emulate', { credentials: defined({ username: flags.user, password, origin: flags.origin }) }, flags, () => 'Credentials set.');
    });

  pageOptions(set.command('media').description('Emulate media features; --color-scheme uses the appearance setting'))
    .option('--color-scheme <dark|light|system>', 'prefers-color-scheme')
    .option('--reduced-motion <reduce|no-preference|clear>', 'prefers-reduced-motion')
    .option('--forced-colors <active|none|clear>', 'forced-colors')
    .option('--contrast <more|less|no-preference|clear>', 'prefers-contrast')
    .option('--type <screen|print|clear>', 'The media type')
    .action(async (flags: Flags & { colorScheme?: string; reducedMotion?: string; forcedColors?: string; contrast?: string; type?: string }) => {
      const value = (option: string | undefined) => (option === undefined ? undefined : option === 'clear' ? null : option);
      const media = defined({ reducedMotion: value(flags.reducedMotion), forcedColors: value(flags.forcedColors), contrast: value(flags.contrast), type: value(flags.type) });
      if (flags.colorScheme !== undefined) await send('appearance', { colorScheme: flags.colorScheme }, flags, () => `Color scheme ${String(flags.colorScheme)}.`);
      if (Object.keys(media).length > 0) await send('emulate', { media }, flags, () => 'Media set.');
    });

  pageOptions(set.command('device <preset>').description('Use a device preset (for example iphone-15, pixel-7, ipad-air)'))
    .option('--landscape', 'Landscape orientation')
    .action((preset: string, flags: Flags & { landscape?: boolean }) =>
      send('resize', { mode: 'preset', preset, orientation: flags.landscape ? 'landscape' : 'portrait' }, flags, (answer) => `Viewport ${JSON.stringify(answer.viewport ?? answer.setting)}.`),
    );

  pageOptions(set.command('reset').description('Clear every override you set on this tab')).action((flags: Flags) => send('emulate', { reset: true }, flags, () => 'Environment reset.'));
}

function registerStorageCommands(browser: Command): void {
  const cookie = browser.command('cookie').description("Read or change the tab profile's cookies");
  pageOptions(cookie.command('get').description('Cookies for the page URL (or --url)'))
    .option('--url <url>', 'Default: the page URL')
    .option('--name <name>', 'Only this cookie')
    .action((flags: Flags & { url?: string; name?: string }) => send('cookies', defined({ action: 'get', url: flags.url, name: flags.name }), flags));
  pageOptions(cookie.command('set').description('Set a cookie'))
    .requiredOption('--name <name>', 'Cookie name')
    .requiredOption('--value <value>', 'Cookie value')
    .option('--url <url>', 'Default: the page URL')
    .option('--domain <domain>', 'Instead of --url')
    .option('--path <path>', "With --domain; default '/'")
    .option('--secure', 'Secure')
    .option('--http-only', 'HttpOnly')
    .option('--same-site <Strict|Lax|None>', 'SameSite')
    .option('--expires <epoch>', 'Epoch seconds; omit for a session cookie')
    .action((flags: Flags & { name: string; value: string; url?: string; domain?: string; path?: string; secure?: boolean; httpOnly?: boolean; sameSite?: string; expires?: string }) =>
      send(
        'cookies',
        defined({
          action: 'set',
          name: flags.name,
          value: flags.value,
          url: flags.url,
          domain: flags.domain,
          path: flags.path,
          secure: flags.secure,
          httpOnly: flags.httpOnly,
          sameSite: flags.sameSite,
          expires: num(flags.expires),
        }),
        flags,
        () => 'Cookie set.',
      ),
    );
  pageOptions(cookie.command('delete').description('Delete a cookie'))
    .requiredOption('--name <name>', 'Cookie name')
    .option('--domain <domain>', 'Only this domain')
    .option('--path <path>', 'Only this path')
    .action((flags: Flags & { name: string; domain?: string; path?: string }) =>
      send('cookies', defined({ action: 'delete', name: flags.name, domain: flags.domain, path: flags.path }), flags, (answer) => `Deleted ${String(answer.deleted ?? 0)}.`),
    );

  pageOptions(browser.command('storage <area> <action>').description('localStorage or sessionStorage: <local|session> <get|set|clear>'))
    .option('--key <key>', 'get: one key; set: required')
    .option('--value <value>', 'set: the value')
    .option('--value-stdin', 'set: read the value from stdin')
    .action(async (area: string, action: string, flags: Flags & { key?: string; value?: string; valueStdin?: boolean }) => {
      const value = flags.valueStdin ? await readStdin() : flags.value;
      return send('storage', defined({ area, action, key: flags.key, value }), flags, (answer) => (action === 'get' ? JSON.stringify(answer.entries ?? answer.value ?? null, null, 2) : 'Done.'));
    });

  pageOptions(browser.command('clipboard <action>').description("read or write the tab's clipboard"))
    .option('--text <text>', 'write: the text')
    .option('--stdin', 'write: read the text from stdin')
    .action(async (action: string, flags: Flags & { text?: string; stdin?: boolean }) => {
      const text = action === 'write' ? (flags.stdin ? await readStdin() : flags.text) : undefined;
      return send('clipboard', defined({ action, text }), flags, (answer) => (action === 'read' ? String(answer.text ?? '') : 'Copied.'));
    });
}

function registerCaptureCommands(browser: Command): void {
  pageOptions(browser.command('console').description("The tab's console messages (newest last)"))
    .option('--limit <n>', 'At most 200, default 50')
    .option('--level <levels>', 'Comma-separated: log,info,warning,error,debug')
    .option('--since <iso>', "Only after this time (the last answer's now)")
    .action((flags: Flags & { limit?: string; level?: string; since?: string }) =>
      send('console', defined({ limit: num(flags.limit), level: list(flags.level), since: flags.since }), flags, (answer) =>
        entriesText(answer, (entry) => `${String(entry.timestamp)}  ${String(entry.level)}  ${String(entry.text)}`),
      ),
    );

  pageOptions(browser.command('network').description("The tab's network requests (newest last)"))
    .option('--limit <n>', 'At most 200, default 50')
    .option('--since <iso>', "Only after this time (the last answer's now)")
    .option('--failed', 'Only failed requests')
    .option('--url <text>', 'Only URLs containing this text')
    .option('--type <resourceType>', 'Only this type: document, xhr, fetch, script, ...')
    .action((flags: Flags & { limit?: string; since?: string; failed?: boolean; url?: string; type?: string }) =>
      send('network', defined({ limit: num(flags.limit), since: flags.since, failedOnly: flags.failed, urlIncludes: flags.url, resourceType: flags.type }), flags, (answer) =>
        entriesText(answer, (entry) => `${String(entry.timestamp)}  ${String(entry.method)}  ${entry.failed ? `failed ${String(entry.errorText ?? '')}` : String(entry.status)}  ${String(entry.url)}`),
      ),
    );

  pageOptions(browser.command('capture <action>').description('Record network traffic as a HAR file: start, then stop prints the path'))
    .option('--bodies', 'start: keep text response bodies')
    .action((action: string, flags: Flags & { bodies?: boolean }) =>
      send('capture', defined({ action, includeBodies: flags.bodies }), flags, (answer) => (action === 'stop' ? fileAnswer(answer) : 'Capturing.')),
    );

  pageOptions(browser.command('record <action>').description('Record a video of the tab: start, then stop prints the path'))
    .action((action: string, flags: Flags) => send('recording', { action }, flags, (answer) => (action === 'stop' ? fileAnswer(answer) : 'Recording.')));

  pageOptions(browser.command('pdf').description('Save the page as a PDF and print its path'))
    .option('--landscape', 'Landscape')
    .option('--format <Letter|A4|Legal>', 'Paper format')
    .action((flags: Flags & { landscape?: boolean; format?: string }) => send('pdf', defined({ landscape: flags.landscape, format: flags.format }), flags, fileAnswer));

  pageOptions(browser.command('full-screenshot').description('Save a screenshot of the whole page'))
    .option('--format <png|jpeg>', 'Image format (default png)')
    .option('--out <file>', 'Where to write it (default ./browser-<tabId>-full-<epoch ms>.<ext>)')
    .action(async (flags: Flags & { format?: string; out?: string }) => {
      const answer = await browserRequest(agentPath('screenshot'), { method: 'POST', body: { ...tabField(flags), ...defined({ format: flags.format }), fullPage: true } });
      if (!answer) return;
      const body = answer.body as Json;
      const extension = body.mimeType === 'image/jpeg' ? 'jpg' : 'png';
      const out = path.resolve(flags.out ?? `browser-${flags.tab ?? 'current'}-full-${Date.now()}.${extension}`);
      await writeFile(out, Buffer.from(String(body.data), 'base64'));
      const { data: _data, ...rest } = body;
      console.log(flags.json ? JSON.stringify({ ...rest, path: out }, null, 2) : out);
    });

  pageOptions(browser.command('download').description('Click an element that starts a download and wait for the file'))
    .option('--element <ref>', 'A ref from `pan browser snapshot`')
    .option('--selector <selector>', 'A CSS selector, or xpath=//...')
    .option('--id <downloadId>', 'Wait for an earlier download instead')
    .option('--path <file>', 'Copy the finished file here (inside your workspace or ~/.overdeck/tmp)')
    .option('--timeout <ms>', 'At most 50000, default 15000')
    .option('--expect-url <url>', 'Refuse unless the tab is at exactly this URL')
    .action((flags: Flags & { element?: string; selector?: string; id?: string; path?: string; timeout?: string; expectUrl?: string }) => {
      const target = flags.element !== undefined ? { ref: flags.element } : flags.selector !== undefined ? { selector: flags.selector } : undefined;
      return send(
        'download',
        defined({ target, downloadId: flags.id, path: flags.path ? path.resolve(flags.path) : undefined, timeoutMs: num(flags.timeout), expectUrl: flags.expectUrl }),
        flags,
        (answer) => (answer.state === 'inProgress' ? `Still downloading; run pan browser download --id ${String(answer.downloadId)}` : String(answer.path ?? `${String(answer.state)}: ${String(answer.fileName ?? '')}`)),
      );
    });
}

function registerInterceptCommands(browser: Command): void {
  const intercept = browser.command('intercept').description("Change how the tab's requests are handled");
  pageOptions(intercept.command('enable').description('Add request rules (one per pattern)'))
    .option('--patterns <globs>', 'Comma-separated URL globs (default **/*)')
    .option('--action <continue|abort|fulfill>', "Default 'continue'")
    .option('--status <n>', 'fulfill: HTTP status (default 200)')
    .option('--content-type <type>', 'fulfill: Content-Type')
    .option('--body <text>', 'fulfill: the response body')
    .option('--body-file <path>', 'fulfill: read the body from a file')
    .option('--header <name:value>', 'An extra header (repeatable)', collectHeader)
    .action(async (flags: Flags & { patterns?: string; action?: string; status?: string; contentType?: string; body?: string; bodyFile?: string; header?: Record<string, string> }) => {
      const body = flags.bodyFile !== undefined ? await readFile(flags.bodyFile, 'utf8') : flags.body;
      const rule = defined({ action: flags.action, status: num(flags.status), contentType: flags.contentType, body, headers: flags.header });
      return send('intercept', defined({ action: 'enable', patterns: list(flags.patterns), rule: Object.keys(rule).length > 0 ? rule : undefined }), flags);
    });
  pageOptions(intercept.command('disable').description('Remove one rule (--rule) or all of yours'))
    .option('--rule <id>', 'The rule id')
    .action((flags: Flags & { rule?: string }) => send('intercept', defined({ action: 'disable', ruleId: flags.rule }), flags));
  pageOptions(intercept.command('list').description('List the rules and their recent hits')).action((flags: Flags) => send('intercept', { action: 'list' }, flags));
}

export function registerBrowserObserveCommands(browser: Command): void {
  registerCaptureCommands(browser);
  registerInterceptCommands(browser);
  registerSetCommands(browser);
  registerStorageCommands(browser);

  pageOptions(browser.command('viewport').description('Set a freeform viewport size'))
    .requiredOption('--width <px>', 'Width in CSS pixels')
    .requiredOption('--height <px>', 'Height in CSS pixels')
    .option('--scale <n>', 'Not supported (D-9)')
    .option('--mobile', 'Not supported (D-9)')
    .action((flags: Flags & { width: string; height: string; scale?: string; mobile?: boolean }) => {
      if (flags.scale !== undefined || flags.mobile) {
        console.error(SCALE_MOBILE_REFUSAL);
        process.exitCode = 2;
        return;
      }
      return send('resize', { mode: 'freeform', width: num(flags.width), height: num(flags.height) }, flags, (answer) => `Viewport ${JSON.stringify(answer.viewport ?? answer.setting)}.`);
    });

  pageOptions(browser.command('geolocation').description('Override the location the page sees (--clear removes it)'))
    .option('--latitude <lat>', 'Latitude')
    .option('--longitude <lon>', 'Longitude')
    .option('--accuracy <m>', 'Accuracy in metres (default 100)')
    .option('--clear', 'Remove the override')
    .action((flags: Flags & { latitude?: string; longitude?: string; accuracy?: string; clear?: boolean }) => {
      if (flags.clear) return send('emulate', { geolocation: null }, flags, () => 'Location cleared.');
      if (flags.latitude === undefined || flags.longitude === undefined) {
        console.error('Pass --latitude and --longitude, or --clear.');
        process.exitCode = 2;
        return;
      }
      return send('emulate', { geolocation: defined({ latitude: num(flags.latitude), longitude: num(flags.longitude), accuracy: num(flags.accuracy) }) }, flags, (answer) =>
        String(answer.message ?? `Location set (permission: ${String(answer.geolocationPermission ?? 'unknown')}).`),
      );
    });
}
