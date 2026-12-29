// slack-live-check-lib.mjs — logic for the Slack app live check (PAN-6604 WI-1).
//
// `fetch`, `now` and `print` are injected, so the unit tests run with no network and no real
// timers. The CLI is scripts/anywhere/slack-live-check.mjs.
//
// Rules this module keeps (PAN-6604 NFR-1):
//   - It sends each request once and never retries a refused one.
//   - A missing input is a named failure, never a pass.
//   - A step's detail holds HTTP statuses and known error codes only. Response text, tokens,
//     secrets and scanned lines never reach the output.
import { createHmac, randomUUID } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

export const DEFAULT_CONNECT = 'https://connect.overdeck.ai';
export const SLACK_AUTH_TEST_URL = 'https://slack.com/api/auth.test';
/** One second more than the Worker's SLACK_MAX_SKEW_SECONDS. */
export const STALE_OFFSET_SECONDS = 301;

export const USAGE =
  'health [--connect <url>] [--signing-secret-file <path>] | ' +
  'replay --signing-secret-file <path> --team <T…> --channel <C…> --ts <ts> --user <U…> --bot-user <U…> [--connect <url>] | ' +
  'auth-test --token-file <path> | scan [--marker <word>]… <file-or-dir>…';

/** Error codes the connect Worker answers with. Anything else is reported by status only. */
const KNOWN_ERROR_CODES = new Set([
  'slack_not_configured',
  'bad_signature',
  'stale',
  'bad_json',
  'bad_payload',
  'bad_request',
  'too_large',
  'rate_limited',
  'internal_error',
  'not_found',
]);

const SLACK_ERROR_RE = /^[a-z_]{1,64}$/;
const ID_RE = /^[A-Z0-9]{1,32}$/;
const TS_RE = /^\d{1,16}\.\d{1,12}$/;

const SCAN_PATTERNS = [
  { name: 'xox[a-z]-', re: /xox[a-z]-/ },
  { name: 'xapp-', re: /xapp-/ },
  { name: 'xoxe.', re: /xoxe\./ },
  { name: 'Bearer', re: /Bearer / },
  { name: 'client_secret', re: /client_secret/ },
  // Also as a log holds it: escaped inside a JSON string, or URL-encoded in a button click's form body.
  { name: '"response_url"', re: /(?:"|%22)response_url(?:\\*"|%22)/ },
  { name: 'hooks.slack.com', re: /hooks\.slack\.com/ },
  { name: '-----BEGIN', re: /-----BEGIN/ },
];

/** Slack's request signature. `timestamp` is in seconds, not milliseconds. */
export function signSlack(secret, timestamp, bodyText) {
  return `v0=${createHmac('sha256', secret).update(`v0:${timestamp}:${bodyText}`).digest('hex')}`;
}

function signedPost(secret, timestamp, bodyText, extraHeaders = {}) {
  return {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Slack-Request-Timestamp': String(timestamp),
      'X-Slack-Signature': signSlack(secret, timestamp, bodyText),
      ...extraHeaders,
    },
    body: bodyText,
  };
}

async function readJson(response) {
  try {
    const value = JSON.parse(await response.text());
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function errorCode(body) {
  const code = body?.error;
  return typeof code === 'string' && KNOWN_ERROR_CODES.has(code) ? code : null;
}

function statusDetail(status, body) {
  const code = errorCode(body);
  return code === null ? `HTTP ${status}` : `HTTP ${status} ${code}`;
}

const trimBase = (connect) => connect.replace(/\/+$/, '');
const seconds = (now) => Math.floor(now() / 1000);

async function runStep(name, run) {
  try {
    return { name, ...(await run()) };
  } catch {
    return { name, ok: false, detail: 'unreachable' };
  }
}

/**
 * Checks the deployed Worker's Slack configuration and its webhook refusals.
 * Six requests with a signing secret, four without; each runs once.
 * @returns {Promise<{ name: string, ok: boolean, detail: string }[]>}
 */
export async function checkHealth({ connect, fetch, now, signingSecret }) {
  const base = trimBase(connect);
  const eventsUrl = `${base}/i/slack/events`;
  const steps = [];

  steps.push(await runStep('healthz', async () => {
    const response = await fetch(`${base}/healthz`);
    const body = await readJson(response);
    if (body?.slack === false) return { ok: false, detail: 'slack_not_configured' };
    if (response.status !== 200 || body === null) return { ok: false, detail: statusDetail(response.status, body) };
    if (body.slack !== true) return { ok: false, detail: 'slack missing from healthz' };
    return { ok: true, detail: 'HTTP 200' };
  }));

  steps.push(await runStep('install-without-state', async () => {
    const response = await fetch(`${base}/i/slack/install`);
    return { ok: response.status === 400, detail: statusDetail(response.status, await readJson(response)) };
  }));

  for (const [name, url] of [
    ['events-bad-signature', eventsUrl],
    ['interactivity-bad-signature', `${base}/i/slack/interactivity`],
  ]) {
    steps.push(await runStep(name, async () => {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Slack-Request-Timestamp': String(seconds(now)),
          'X-Slack-Signature': `v0=${'0'.repeat(64)}`,
        },
        body: JSON.stringify({ type: 'livecheck' }),
      });
      const body = await readJson(response);
      return { ok: response.status === 401 && errorCode(body) === 'bad_signature', detail: statusDetail(response.status, body) };
    }));
  }

  if (!signingSecret) {
    for (const name of ['events-stale', 'events-challenge']) steps.push({ name, ok: false, detail: 'no signing secret' });
    return steps;
  }

  steps.push(await runStep('events-stale', async () => {
    const response = await fetch(eventsUrl, signedPost(signingSecret, seconds(now) - STALE_OFFSET_SECONDS, JSON.stringify({ type: 'livecheck' })));
    const body = await readJson(response);
    return { ok: response.status === 401 && errorCode(body) === 'stale', detail: statusDetail(response.status, body) };
  }));

  steps.push(await runStep('events-challenge', async () => {
    const challenge = randomUUID();
    const response = await fetch(eventsUrl, signedPost(signingSecret, seconds(now), JSON.stringify({ type: 'url_verification', challenge })));
    const body = await readJson(response);
    if (response.status === 200 && body?.challenge !== challenge) return { ok: false, detail: 'HTTP 200 without the challenge' };
    return { ok: response.status === 200, detail: statusDetail(response.status, body) };
  }));

  return steps;
}

/**
 * Sends one mention again, as Slack's retry would. The text asks for nothing, so it could start no
 * work even if the Worker's dedupe failed (PRD D-7).
 */
export async function replayMention({ connect, fetch, now, signingSecret, team, channel, ts, user, botUser }) {
  const timestamp = seconds(now);
  const bodyText = JSON.stringify({
    type: 'event_callback',
    team_id: team,
    event_id: `Ev${randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase()}`,
    event_time: timestamp,
    event: { type: 'app_mention', user, text: `<@${botUser}> thanks`, ts, channel, event_ts: ts },
  });
  return runStep('replay', async () => {
    const response = await fetch(
      `${trimBase(connect)}/i/slack/events`,
      signedPost(signingSecret, timestamp, bodyText, { 'X-Slack-Retry-Num': '1', 'X-Slack-Retry-Reason': 'http_timeout' }),
    );
    return { ok: response.status === 200, detail: statusDetail(response.status, await readJson(response)) };
  });
}

/** `auth.test` with a bot token: ok, or Slack's error name. */
export async function authTest({ token, fetch }) {
  return runStep('auth-test', async () => {
    const response = await fetch(SLACK_AUTH_TEST_URL, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    const body = await readJson(response);
    if (response.status === 200 && body?.ok === true) return { ok: true, detail: 'ok' };
    const name = body?.error;
    return { ok: false, detail: typeof name === 'string' && SLACK_ERROR_RE.test(name) ? name : `HTTP ${response.status}` };
  });
}

/**
 * Finds tokens, secrets and marker words. A finding names the pattern and the 1-based line. A marker
 * is named by its position, because the word itself is message text.
 * @returns {{ pattern: string, line: number }[]}
 */
export function scanText(text, markers = []) {
  const findings = [];
  text.split('\n').forEach((lineText, index) => {
    for (const { name, re } of SCAN_PATTERNS) {
      if (re.test(lineText)) findings.push({ pattern: name, line: index + 1 });
    }
    markers.forEach((marker, m) => {
      if (lineText.includes(marker)) findings.push({ pattern: `marker ${m + 1}`, line: index + 1 });
    });
  });
  return findings;
}

async function filesUnder(path) {
  if (!(await stat(path)).isDirectory()) return [path];
  const entries = await readdir(path);
  return (await Promise.all(entries.map((entry) => filesUnder(join(path, entry))))).flat();
}

async function scanTargets(targets, markers) {
  const steps = [];
  for (const target of targets) {
    try {
      const files = await filesUnder(target);
      if (files.length === 0) steps.push({ name: 'scan', ok: false, detail: `no files in ${target}` });
      for (const file of files) {
        const findings = scanText(await readFile(file, 'utf8'), markers);
        for (const f of findings) steps.push({ name: 'scan', ok: false, detail: `${file}:${f.line} ${f.pattern}` });
        if (findings.length === 0) steps.push({ name: `scan ${file}`, ok: true, detail: '' });
      }
    } catch {
      steps.push({ name: 'scan', ok: false, detail: `cannot read ${target}` });
    }
  }
  return steps;
}

/** `--name value` pairs and the words between them; null when an option is unknown or has no value. */
function parseArgs(args, allowed) {
  const options = new Map();
  const words = [];
  for (let i = 0; i < args.length; i += 1) {
    if (!args[i].startsWith('--')) {
      words.push(args[i]);
      continue;
    }
    const value = args[i + 1];
    if (!allowed.includes(args[i]) || !value || value.startsWith('--')) return null;
    options.set(args[i], [...(options.get(args[i]) ?? []), value]);
    i += 1;
  }
  return { get: (name) => options.get(name)?.at(-1), all: (name) => options.get(name) ?? [], words };
}

async function readSecret(options, name) {
  const path = options.get(name);
  if (path === undefined) return { problem: `${name} is required` };
  try {
    const value = (await readFile(path, 'utf8')).trim();
    return value === '' ? { problem: `${name} is empty` } : { value };
  } catch {
    return { problem: `cannot read ${name}` };
  }
}

async function stepsFor(command, args, { fetch, now, print }) {
  const refused = (detail) => [{ name: command, ok: false, detail }];

  if (command === 'health') {
    const options = parseArgs(args, ['--connect', '--signing-secret-file']);
    if (options === null || options.words.length > 0) return null;
    let signingSecret;
    if (options.get('--signing-secret-file') !== undefined) {
      const secret = await readSecret(options, '--signing-secret-file');
      if (secret.problem) return refused(secret.problem);
      signingSecret = secret.value;
    }
    return checkHealth({ connect: options.get('--connect') ?? DEFAULT_CONNECT, fetch, now, signingSecret });
  }

  if (command === 'replay') {
    const options = parseArgs(args, ['--connect', '--signing-secret-file', '--team', '--channel', '--ts', '--user', '--bot-user']);
    if (options === null || options.words.length > 0) return null;
    for (const [name, re] of [['--team', ID_RE], ['--channel', ID_RE], ['--ts', TS_RE], ['--user', ID_RE], ['--bot-user', ID_RE]]) {
      if (!re.test(options.get(name) ?? '')) return refused(`${name} is missing or malformed`);
    }
    const secret = await readSecret(options, '--signing-secret-file');
    if (secret.problem) return refused(secret.problem);
    const step = await replayMention({
      connect: options.get('--connect') ?? DEFAULT_CONNECT,
      fetch,
      now,
      signingSecret: secret.value,
      team: options.get('--team'),
      channel: options.get('--channel'),
      ts: options.get('--ts'),
      user: options.get('--user'),
      botUser: options.get('--bot-user'),
    });
    if (step.ok) print('note: a 200 does not prove the dedupe. The Worker log must show slack-events with the outcome "duplicate".');
    return [step];
  }

  if (command === 'auth-test') {
    const options = parseArgs(args, ['--token-file']);
    if (options === null || options.words.length > 0) return null;
    const token = await readSecret(options, '--token-file');
    return token.problem ? refused(token.problem) : [await authTest({ token: token.value, fetch })];
  }

  if (command === 'scan') {
    const options = parseArgs(args, ['--marker']);
    if (options === null || options.words.length === 0) return null;
    return scanTargets(options.words, options.all('--marker'));
  }

  return null;
}

/** Runs one command, prints its lines and returns the exit code. */
export async function runCli(argv, io) {
  const [command, ...args] = argv;
  const steps = (await stepsFor(command, args, io)) ?? [{ name: 'usage', ok: false, detail: USAGE }];
  for (const s of steps) io.print(s.ok ? `ok   ${s.name}` : `FAILED ${s.name}: ${s.detail}`);
  return steps.every((s) => s.ok) ? 0 : 1;
}
