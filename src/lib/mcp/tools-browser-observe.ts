/**
 * Agent browser observe and environment tools (PAN-6043, P7 of the browser epic PAN-6035, PRD
 * §5.12, D-20): one `browser_*` tool per `/api/browser/agent/*` observe route. The routes apply
 * the caller, access, scope, control and profile-data rules; these tools pass the arguments and
 * shape the answer. Page data (console, network, intercept hits, cookies, storage, clipboard)
 * starts with the untrusted-page sentence (D-5); HAR, PDF and video answers are file paths.
 * Secrets never go in tool arguments, so `browser_emulate` takes a sign-in password only as a
 * `passwordFile` that request_secret delivered (D-8).
 */
import { EXPECT_URL, TARGET, TIMEOUT, post, untrusted } from './tools-browser.js';
import type { OverdeckTool } from './tool.js';

const LIMIT = { type: 'integer', minimum: 1, maximum: 200, description: 'Newest entries to return, default 50, at most 200.' } as const;
const SINCE = { type: 'string', description: 'ISO time: only entries after it. Pass `now` from your last answer.' } as const;
const START_STOP = { type: 'string', enum: ['start', 'stop'] } as const;
const PROFILE_REFUSAL = 'Refused on tabs in another profile.';
const NULLABLE = (values: readonly string[]) => ({ type: ['string', 'null'], enum: [...values, null] }) as const;

const browserConsole = post(
  'browser_console',
  'Read browser console',
  '/api/browser/agent/console',
  "Read the tab's console messages (newest last). Pass since=<now from the last answer> to get only new ones.",
  'read:state',
  {
    limit: LIMIT,
    since: SINCE,
    level: { type: ['string', 'array'], items: { type: 'string' }, description: 'Only these levels: log, info, warning, error, debug.' },
  },
  [],
  untrusted,
);

const browserNetwork = post(
  'browser_network',
  'Read browser network requests',
  '/api/browser/agent/network',
  "Read the tab's network requests (newest last). Pass since=<now from the last answer> to get only new ones.",
  'read:state',
  {
    limit: LIMIT,
    since: SINCE,
    failedOnly: { type: 'boolean' },
    urlIncludes: { type: 'string', description: 'Only URLs containing this text.' },
    resourceType: { type: 'string', description: 'Only this type: document, xhr, fetch, script, stylesheet, image, ...' },
  },
  [],
  untrusted,
);

const browserCapture = post(
  'browser_capture',
  'Capture browser network traffic',
  '/api/browser/agent/capture',
  `Record the tab's network traffic as a HAR file. action=start, then action=stop returns the file path. The file holds untrusted page data and request headers. ${PROFILE_REFUSAL}`,
  'tell',
  { action: START_STOP, includeBodies: { type: 'boolean', description: 'Keep text response bodies (each at most 1 MiB). Default false.' } },
  ['action'],
);

const browserIntercept = post(
  'browser_intercept',
  'Change browser request handling',
  '/api/browser/agent/intercept',
  `Change how the tab's requests are handled: enable rules (continue with extra headers, abort, or fulfill with your own response), list them and their hits, or disable them. Rules end when you release the tab. ${PROFILE_REFUSAL}`,
  'tell',
  {
    action: { type: 'string', enum: ['enable', 'disable', 'list'] },
    patterns: { type: 'array', items: { type: 'string' }, description: 'URL globs for enable, one rule each. Default **/*.' },
    rule: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['continue', 'abort', 'fulfill'], description: "Default 'continue'." },
        headers: { type: 'object', additionalProperties: { type: 'string' } },
        status: { type: 'integer' },
        contentType: { type: 'string' },
        body: { type: 'string', description: 'For fulfill; at most 1 MiB.' },
      },
    },
    ruleId: { type: 'string', description: 'disable: remove only this rule. Omit to remove all of yours.' },
  },
  ['action'],
  untrusted,
);

const browserEmulate = post(
  'browser_emulate',
  'Emulate browser environment',
  '/api/browser/agent/emulate',
  `Set offline mode, extra request headers, geolocation, media features (reduced motion, forced colors, contrast, print media) or HTTP sign-in credentials for this tab; reset clears them. For dark/light use browser_set_appearance; for device sizes use browser_resize. ${PROFILE_REFUSAL}`,
  'tell',
  {
    offline: { type: 'boolean' },
    headers: { type: 'object', additionalProperties: { type: 'string' }, description: 'Extra request headers (at most 20). {} clears them.' },
    geolocation: {
      type: ['object', 'null'],
      properties: { latitude: { type: 'number' }, longitude: { type: 'number' }, accuracy: { type: 'number' } },
      required: ['latitude', 'longitude'],
      description: 'null clears it. The page still needs location permission.',
    },
    media: {
      type: 'object',
      properties: {
        reducedMotion: NULLABLE(['reduce', 'no-preference']),
        forcedColors: NULLABLE(['active', 'none']),
        contrast: NULLABLE(['more', 'less', 'no-preference']),
        type: NULLABLE(['screen', 'print']),
      },
      description: 'null clears one feature.',
    },
    credentials: {
      type: ['object', 'null'],
      properties: {
        username: { type: 'string' },
        passwordFile: { type: 'string', description: 'Absolute path of the file request_secret delivered to you. Never put a password in arguments.' },
        origin: { type: 'string', description: "The origin to sign in to. Default: the tab's page origin." },
      },
      required: ['username', 'passwordFile'],
      description: 'Answer HTTP sign-in prompts from one origin. null clears them.',
    },
    reset: { type: 'boolean', description: 'Clear every override on this tab.' },
  },
);

const browserCookies = post(
  'browser_cookies',
  'Read or change browser cookies',
  '/api/browser/agent/cookies',
  `Get, set or delete cookies of the tab's profile (get defaults to the page URL). ${PROFILE_REFUSAL}`,
  'tell',
  {
    action: { type: 'string', enum: ['get', 'set', 'delete'] },
    url: { type: 'string' },
    name: { type: 'string' },
    value: { type: 'string' },
    domain: { type: 'string' },
    path: { type: 'string' },
    secure: { type: 'boolean' },
    httpOnly: { type: 'boolean' },
    sameSite: { type: 'string', enum: ['Strict', 'Lax', 'None'] },
    expires: { type: 'number', description: 'Epoch seconds. Omit for a session cookie.' },
  },
  ['action'],
  untrusted,
);

const browserStorage = post(
  'browser_storage',
  'Read or change page storage',
  '/api/browser/agent/storage',
  `Get, set or clear the page's localStorage or sessionStorage. ${PROFILE_REFUSAL}`,
  'tell',
  {
    area: { type: 'string', enum: ['local', 'session'] },
    action: { type: 'string', enum: ['get', 'set', 'clear'] },
    key: { type: 'string', description: 'get: one key (omit for all entries); set: required.' },
    value: { type: 'string' },
  },
  ['area', 'action'],
  untrusted,
);

const browserClipboard = post(
  'browser_clipboard',
  'Use browser clipboard',
  '/api/browser/agent/clipboard',
  `Write text to the tab's clipboard so the page can paste it, or read what the page copied. ${PROFILE_REFUSAL}`,
  'tell',
  { action: { type: 'string', enum: ['read', 'write'] }, text: { type: 'string' } },
  ['action'],
  untrusted,
);

const browserPdf = post(
  'browser_pdf',
  'Save page as PDF',
  '/api/browser/agent/pdf',
  'Save the page as a PDF and return its path.',
  'read:state',
  { landscape: { type: 'boolean' }, format: { type: 'string', enum: ['Letter', 'A4', 'Legal'] }, printBackground: { type: 'boolean', description: 'Default true.' } },
);

const browserDownload = post(
  'browser_download',
  'Download file from page',
  '/api/browser/agent/download',
  `Click an element that starts a download and wait for the file; returns its path. If it is still downloading, call again with downloadId. ${PROFILE_REFUSAL}`,
  'tell',
  {
    target: TARGET,
    downloadId: { type: 'string' },
    path: { type: 'string', description: 'Copy the finished file here: an absolute path inside your workspace or ~/.overdeck/tmp.' },
    timeoutMs: TIMEOUT,
    expectUrl: EXPECT_URL,
  },
);

const browserRecord = post(
  'browser_record',
  'Record browser tab',
  '/api/browser/agent/recording',
  'Record a video of the tab (action=start, then stop returns the file path; at most 50 MiB).',
  'tell',
  { action: START_STOP },
  ['action'],
);

export const BROWSER_OBSERVE_TOOLS: readonly OverdeckTool[] = [
  browserConsole,
  browserNetwork,
  browserCapture,
  browserIntercept,
  browserEmulate,
  browserCookies,
  browserStorage,
  browserClipboard,
  browserPdf,
  browserDownload,
  browserRecord,
];
