#!/usr/bin/env node
// jira-live-check.mjs — local checks for the Jira sign-in live check (PAN-6928 WI-1).
//
// Commands (each line of output is "ok   <step>" or "FAILED <step>: <detail>"; exit 0 on success,
// 1 on failure). No command retries a request.
//   health [--connect <url>] [--account <url>]
//       Three requests: connect /healthz reports jira true, /i/jira/install with no state answers
//       400 (not 503), and account /auth/connect-install with no parameters answers 400 (not 404).
//   consent --client-file <p> --secret-file <p> --out <grant-file> [--port 8719]
//       Prints the authorize URL, waits up to 10 minutes for one callback on
//       http://localhost:<port>/callback, checks state, exchanges the code, reads the sites and
//       writes { access_token, refresh_token, expires_at } to --out with mode 0600. Prints the site
//       count, each cloudId with its scopes, and expires_in.
//   resources --grant-file <p>
//       Reads accessible-resources with the stored access token and prints the cloudIds.
//   refresh --client-file <p> --secret-file <p> --grant-file <p>
//       Refreshes the grant, writes the rotated tokens back (mode 0600), prints status and expires_in.
//   exercise --dashboard <url> --token-file <p> --workspace <id> --project <KEY>
//       Runs the PRD D-6 sequence through the dashboard's Jira request route. Stops at the first
//       non-2xx call. Prints method, path template, status and the created key, never a body.
//   scan <file-or-dir>...
//       Fails when a file holds a token or a secret. Prints file names and line numbers only.
//
// Secrets (client id and secret, the internal token, grants) come only from files, never from
// arguments or the environment. Pure logic lives in jira-live-check-lib.mjs.
import { randomBytes } from 'node:crypto';
import { chmod, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import {
  authorizeUrl,
  checkHealth,
  DEFAULT_ACCOUNT,
  DEFAULT_CONNECT,
  exchangeCode,
  exerciseGrant,
  readResources,
  refreshGrant,
  scanText,
  stepLines,
} from './jira-live-check-lib.mjs';

const CONSENT_WAIT_MS = 10 * 60 * 1000;
const [command, ...rest] = process.argv.slice(2);
let failed = false;
const ok = (step) => console.log(`ok   ${step}`);
const fail = (step, detail) => {
  failed = true;
  console.log(`FAILED ${step}: ${detail}`);
};
const printSteps = (steps) => {
  for (const line of stepLines(steps)) console.log(line);
  if (steps.some((s) => !s.ok)) failed = true;
};

function option(name) {
  const index = rest.indexOf(name);
  return index === -1 ? undefined : rest[index + 1];
}

async function secretFile(step, name) {
  const path = option(name);
  if (path === undefined) {
    fail(step, `${name} is required`);
    return undefined;
  }
  let value;
  try {
    value = (await readFile(path, 'utf8')).trim();
  } catch {
    fail(step, `cannot read ${name}`);
    return undefined;
  }
  if (value === '') {
    fail(step, `${name} is empty`);
    return undefined;
  }
  return value;
}

/** The grant file: { access_token, refresh_token, expires_at }. */
async function readGrant(step) {
  const text = await secretFile(step, '--grant-file');
  if (text === undefined) return undefined;
  try {
    const grant = JSON.parse(text);
    if (typeof grant.access_token === 'string' && typeof grant.refresh_token === 'string') return grant;
  } catch {
    // reported below
  }
  fail(step, '--grant-file is not a grant file');
  return undefined;
}

async function writeGrant(path, tokens) {
  const grant = {
    access_token: tokens.accessToken,
    refresh_token: tokens.refreshToken,
    expires_at: new Date(Date.now() + tokens.expiresIn * 1000).toISOString(),
  };
  await writeFile(path, `${JSON.stringify(grant, null, 2)}\n`, { mode: 0o600 });
  // writeFile keeps an existing file's mode, so set it again.
  await chmod(path, 0o600);
}

function printSites(sites) {
  ok(`sites=${sites.length}`);
  for (const site of sites) ok(`site ${site.cloudId} scopes ${site.scopes.join(' ') || '(none)'}`);
}

async function filesUnder(path) {
  if (!(await stat(path)).isDirectory()) return [path];
  const entries = await readdir(path, { withFileTypes: true });
  const nested = await Promise.all(entries.map((e) => filesUnder(join(path, e.name))));
  return nested.flat();
}

/**
 * Listens on localhost:<port> (both 127.0.0.1 and ::1, never every interface) for one callback.
 * Resolves with { code } or { error }, or { error: 'timeout' } after CONSENT_WAIT_MS.
 */
function waitForCallback(port, state) {
  return new Promise((resolve) => {
    const servers = [];
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const server of servers) server.close();
      resolve(result);
    };
    const timer = setTimeout(() => finish({ error: 'timeout' }), CONSENT_WAIT_MS);
    const handler = (req, res) => {
      const url = new URL(req.url ?? '/', `http://localhost:${port}`);
      if (url.pathname !== '/callback') {
        res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' }).end('The Jira live check has this answer; see its terminal for the result. You can close this tab.');
      if (url.searchParams.get('state') !== state) finish({ error: 'state does not match' });
      else if (url.searchParams.get('error') !== null) finish({ error: 'Atlassian answered an error instead of a code' });
      else if (!url.searchParams.get('code')) finish({ error: 'callback has no code' });
      else finish({ code: url.searchParams.get('code') });
    };
    let refused = 0;
    for (const host of ['127.0.0.1', '::1']) {
      const server = createServer(handler);
      servers.push(server);
      server.on('error', () => {
        refused += 1;
        if (refused === 2) finish({ error: `cannot listen on port ${port}` });
      });
      server.listen(port, host);
    }
  });
}

if (command === 'health') {
  const result = await checkHealth({ connect: option('--connect') ?? DEFAULT_CONNECT, account: option('--account') ?? DEFAULT_ACCOUNT, fetch });
  printSteps(result.steps);
} else if (command === 'consent') {
  const clientId = await secretFile('consent', '--client-file');
  const clientSecret = await secretFile('consent', '--secret-file');
  const out = option('--out');
  const port = Number(option('--port') ?? '8719');
  if (out === undefined) fail('consent', '--out is required');
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail('consent', '--port is not a port');
  if (!failed) {
    const redirectUri = `http://localhost:${port}/callback`;
    const state = randomBytes(16).toString('hex');
    ok(`authorize ${authorizeUrl({ clientId, redirectUri, state })}`);
    const callback = await waitForCallback(port, state);
    if (callback.error !== undefined) {
      fail('callback', callback.error);
    } else {
      ok('callback');
      const exchanged = await exchangeCode({ clientId, clientSecret, code: callback.code, redirectUri, fetch });
      if (!exchanged.ok) {
        fail('exchange', exchanged.detail);
      } else {
        ok(`exchange ${exchanged.detail}`);
        await writeGrant(out, exchanged.tokens);
        ok('grant written (mode 0600)');
        ok(`expires_in ${exchanged.tokens.expiresIn}`);
        const resources = await readResources({ accessToken: exchanged.tokens.accessToken, fetch });
        if (resources.ok) printSites(resources.sites);
        else fail('resources', resources.detail);
      }
    }
  }
} else if (command === 'resources') {
  const grant = await readGrant('resources');
  if (grant !== undefined) {
    const resources = await readResources({ accessToken: grant.access_token, fetch });
    if (resources.ok) printSites(resources.sites);
    else fail('resources', resources.detail);
  }
} else if (command === 'refresh') {
  const clientId = await secretFile('refresh', '--client-file');
  const clientSecret = await secretFile('refresh', '--secret-file');
  const grant = await readGrant('refresh');
  if (!failed) {
    const refreshed = await refreshGrant({ clientId, clientSecret, refreshToken: grant.refresh_token, fetch });
    if (!refreshed.ok) {
      fail('refresh', refreshed.detail);
    } else {
      await writeGrant(option('--grant-file'), refreshed.tokens);
      ok(`refresh ${refreshed.detail} expires_in ${refreshed.tokens.expiresIn}`);
    }
  }
} else if (command === 'exercise') {
  const token = await secretFile('exercise', '--token-file');
  const dashboard = option('--dashboard');
  if (dashboard === undefined) fail('exercise', '--dashboard is required');
  if (!failed) {
    const result = await exerciseGrant({
      dashboard,
      token,
      workspaceId: option('--workspace'),
      project: option('--project'),
      fetch,
      now: Date.now,
    });
    printSteps(result.steps);
  }
} else if (command === 'scan' && rest.length > 0) {
  for (const target of rest) {
    let files;
    try {
      files = await filesUnder(target);
    } catch {
      fail('scan', `cannot read ${target}`);
      continue;
    }
    for (const file of files) {
      const findings = scanText(await readFile(file, 'utf8'));
      for (const f of findings) fail('scan', `${file}:${f.line} ${f.pattern}`);
      if (findings.length === 0) ok(`scan ${file}`);
    }
  }
} else {
  fail(
    'usage',
    'health [--connect <url>] [--account <url>] | consent --client-file <p> --secret-file <p> --out <grant-file> [--port 8719] | resources --grant-file <p> | refresh --client-file <p> --secret-file <p> --grant-file <p> | exercise --dashboard <url> --token-file <p> --workspace <id> --project <KEY> | scan <file-or-dir>...',
  );
}

process.exit(failed ? 1 : 0);
