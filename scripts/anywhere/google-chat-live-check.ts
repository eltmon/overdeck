/**
 * google-chat-live-check.ts: local checks for the Google Chat live check (PAN-7721 WI-1).
 * Run with `npx tsx`. The runbook is docs/GOOGLE-CHAT-LIVE-CHECK.md.
 *
 * Each line of output is `ok   <step>` or `FAILED <step>: <detail>`; exit 0 on success, 1 on failure:
 *   health --expect dark|live [--connect <url>] [--account <url>]
 *       Four requests to the deployed Workers, without a secret and without a retry.
 *   record --port <n> --public-url <url> --project-number <n> --key-file <p> --client-file <p> --out <dir>
 *       Listens on 127.0.0.1 for the probe app's events and stores them masked in <dir>. Ends with Ctrl+C.
 *   probe-off --key-file <p> --space <id>
 *       One post while the probe project's Chat API is off.
 *   upload --key-file <p> --space <id> [--size <bytes>]
 *       Uploads and posts a made-up patch twice, once for each way that Google has (PAN-8250). Test space only.
 *
 * Secrets come only from files: the service account's JSON key and the web client's JSON, as Google
 * downloads them. `scan` is in linear-live-check.mjs and jira-live-check.mjs. The logic is in
 * google-chat-live-check-lib.ts.
 */
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import { CHAT_FILE_LIMITS } from '../../packages/contracts/src/chat-files.ts';
import type { Env, GoogleChatConfig } from '../../services/connect/src/env.ts';
import { parseGoogleChatConfig, productionDeps } from '../../services/connect/src/env.ts';
import type { Step } from './google-chat-live-check-lib.ts';
import { checkHealth, checkUpload, createRecorder, isSpaceId, probeOff, stepLine, UPLOAD_DEFAULT_BYTES } from './google-chat-live-check-lib.ts';

const USAGE = 'health --expect dark|live [--connect <url>] [--account <url>] | record --port <n> --public-url <url> --project-number <n> --key-file <path> --client-file <path> --out <dir> | probe-off --key-file <path> --space <id> | upload --key-file <path> --space <id> [--size <bytes>]';

const [command, ...rest] = process.argv.slice(2);

function print(step: Step): void {
  if (!step.ok) process.exitCode = 1;
  console.log(stepLine(step));
}

/** Ends the program with one failed step. */
class Stop extends Error {}

function option(name: string): string {
  const index = rest.indexOf(name);
  const value = index === -1 ? undefined : rest[index + 1];
  if (value === undefined || value.startsWith('--')) throw new Stop(`${name} is required; ${USAGE}`);
  return value;
}
const optional = (name: string, fallback: string): string => (rest.includes(name) ? option(name) : fallback);

function origin(value: string, name: string): string {
  if (!URL.canParse(value) || new URL(value).protocol !== 'https:') throw new Stop(`${name} must be an https address`);
  return new URL(value).origin;
}

async function secretFile(name: string): Promise<string> {
  const path = option(name);
  try {
    return await readFile(path, 'utf8');
  } catch {
    throw new Stop(`cannot read ${name}`);
  }
}

/** The Worker's own parser, given the downloaded files. */
function configOf(values: { projectNumber: string; client: string; key: string; publicUrl: string }): GoogleChatConfig {
  let web: { client_id?: string; client_secret?: string } = {};
  try {
    web = (JSON.parse(values.client) as { web?: typeof web }).web ?? {};
  } catch {
    // Refused below.
  }
  const config = parseGoogleChatConfig({
    PUBLIC_BASE_URL: values.publicUrl,
    GOOGLE_CHAT_PROJECT_NUMBER: values.projectNumber,
    GOOGLE_CHAT_CLIENT_ID: web.client_id,
    GOOGLE_CHAT_CLIENT_SECRET: web.client_secret,
    GOOGLE_CHAT_SERVICE_ACCOUNT_JSON: values.key,
  } as Env);
  if (config === null) throw new Stop('the Worker would not accept these values: check the project number, the key file and the client file');
  return config;
}

function spaceOption(): string {
  const space = option('--space');
  if (!isSpaceId(space)) throw new Stop('--space must be the id after spaces/');
  return space;
}

/** For a post, which needs only the key; the other values satisfy the Worker's parser. */
const PROBE_URL = 'https://probe.invalid';
const probeConfig = async (): Promise<GoogleChatConfig> =>
  configOf({ projectNumber: '1', client: '{"web":{"client_id":"none","client_secret":"none"}}', key: await secretFile('--key-file'), publicUrl: PROBE_URL });

async function record(): Promise<void> {
  const port = Number(option('--port'));
  if (!Number.isInteger(port) || port < 1024 || port > 65_535) throw new Stop('--port must be a number from 1024 to 65535');
  const publicBaseUrl = origin(option('--public-url'), '--public-url');
  const projectNumber = option('--project-number');
  const out = resolve(option('--out'));
  const config = configOf({ projectNumber, client: await secretFile('--client-file'), key: await secretFile('--key-file'), publicUrl: publicBaseUrl });
  await mkdir(out, { recursive: true, mode: 0o700 });
  if ((await readdir(out)).length > 0) throw new Stop('--out already holds files; name a new folder');

  const recorder = createRecorder({
    config, publicBaseUrl, print,
    deps: productionDeps,
    wait: async (ms) => wait(ms),
    write: async (name, content) => writeFile(join(out, name), content, { mode: 0o600, flag: 'wx' }),
  });
  const server = createServer((incoming, outgoing) => {
    void recorder.handle(requestOf(incoming, port)).then(async (res) => {
      outgoing.writeHead(res.status, Object.fromEntries(res.headers));
      outgoing.end(Buffer.from(await res.arrayBuffer()));
    }).catch(() => {
      print({ name: 'request', ok: false, detail: 'the answer could not be sent' });
      outgoing.destroy();
    });
  });
  server.once('error', () => print({ name: 'listen', ok: false, detail: `port ${port} cannot be used` }));
  server.listen(port, '127.0.0.1', () => {
    print({ name: 'listen', ok: true, detail: `127.0.0.1:${port}, files in ${out}` });
    console.log(`Sign-in page: ${recorder.startUrl}`);
  });
}

function requestOf(incoming: IncomingMessage, port: number): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  const hasBody = incoming.method !== 'GET' && incoming.method !== 'HEAD';
  const init: RequestInit & { duplex?: 'half' } = { method: incoming.method ?? 'GET', headers };
  if (hasBody) Object.assign(init, { body: Readable.toWeb(incoming), duplex: 'half' });
  return new Request(new URL(incoming.url ?? '/', `http://127.0.0.1:${port}`), init);
}

try {
  if (rest.includes('--help')) {
    console.log(USAGE);
  } else if (command === 'health') {
    const expect = option('--expect');
    if (expect !== 'dark' && expect !== 'live') throw new Stop('--expect must be dark or live');
    const connect = origin(optional('--connect', 'https://connect.overdeck.ai'), '--connect');
    const account = origin(optional('--account', 'https://account.overdeck.ai'), '--account');
    for (const step of await checkHealth({ expect, connect, account, fetch })) print(step);
  } else if (command === 'record') {
    await record();
  } else if (command === 'probe-off') {
    const space = spaceOption();
    print(await probeOff({ config: await probeConfig(), publicBaseUrl: PROBE_URL, space, deps: productionDeps }));
  } else if (command === 'upload') {
    const space = spaceOption();
    const size = Number(optional('--size', String(UPLOAD_DEFAULT_BYTES)));
    if (!Number.isInteger(size) || size < 1 || size > CHAT_FILE_LIMITS.fileBytes) throw new Stop(`--size must be a number from 1 to ${CHAT_FILE_LIMITS.fileBytes}`);
    for (const step of await checkUpload({ config: await probeConfig(), space, size, deps: productionDeps, wait: async (ms) => wait(ms) })) print(step);
  } else {
    throw new Stop(USAGE);
  }
} catch (error) {
  print({ name: command ?? 'usage', ok: false, detail: error instanceof Stop ? error.message : 'stopped by an unexpected error' });
}
