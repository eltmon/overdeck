#!/usr/bin/env node
/**
 * measure-idle-tab.mjs (PAN-7355) — how many requests a minute one open, visible,
 * idle dashboard tab sends, by endpoint, with their average size and times.
 *
 * It opens the dashboard in a headless browser and changes nothing there: only GET
 * requests and the session's own `POST /api/dashboard/session` go out. A blocked
 * write is listed apart and not counted, because the page repeats some of them, such
 * as a `read-state` report that one answer would settle in a normal tab.
 *
 * On a server where agents work, something always changes, and each change costs a
 * read. The pass mark of 10 a minute is for a server where nothing does. The first
 * tab after a server start reads each announced answer once more, so run it twice then.
 *
 * Usage:
 *   node scripts/measure-idle-tab.mjs [options]
 *
 * Options:
 *   --url <url>      Dashboard base URL (default: http://localhost:3011)
 *   --path <path>    Page to open, e.g. "/conv/42" (default: /)
 *   --seconds <n>    How long to count, after 15 s to settle (default: 60)
 *   --max <n>        Exit 1 when the tab sends this many requests a minute or more
 */
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';

const SETTLE_MS = 15_000;

/** `/api/conversations/conv-a/changes?x=1` → `/api/conversations/:id/changes`: one row for each endpoint. */
function endpointOf(url) {
  const { pathname, search } = new URL(url);
  const path = pathname
    .replace(/^(\/api\/(?:conversations|workspaces|issues|agents|projects))\/(?!(?:pending-input|resource-allocated|archived|derived-states)(?:\/|$))[^/]+/, '$1/:id');
  return path === '/api/resources' ? `${path}${search}` : path;
}

function readOptions() {
  const { values } = parseArgs({
    options: {
      url: { type: 'string', default: 'http://localhost:3011' },
      path: { type: 'string', default: '/' },
      seconds: { type: 'string', default: '60' },
      max: { type: 'string' },
    },
  });
  const seconds = Number(values.seconds);
  const max = values.max === undefined ? null : Number(values.max);
  if (!(seconds > 0)) throw new Error('--seconds must be a number above 0');
  if (max !== null && !(max > 0)) throw new Error('--max must be a number above 0');
  return { target: new URL(values.path, values.url).href, seconds, max };
}

async function measure({ target, seconds }) {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const blocked = [];
    await page.route('**/*', (route) => {
      const request = route.request();
      const { pathname } = new URL(request.url());
      if (request.method() === 'GET' || (request.method() === 'POST' && pathname === '/api/dashboard/session')) return route.continue();
      blocked.push({ at: Date.now(), name: `${request.method()} ${endpointOf(request.url())}` });
      return route.abort('blockedbyclient');
    });
    const sent = [];
    page.on('request', (request) => {
      if (request.method() !== 'GET' || !new URL(request.url()).pathname.startsWith('/api/')) return;
      sent.push({ at: Date.now(), endpoint: endpointOf(request.url()), request });
    });
    await page.goto(target, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(SETTLE_MS);
    const from = Date.now();
    await page.waitForTimeout(seconds * 1000);
    const until = Date.now();
    const inWindow = ({ at }) => at >= from && at < until;
    const requests = await Promise.all(sent.filter(inWindow).map(async ({ at, endpoint, request }) => {
      // A request that is still open, or that failed, has no size.
      const sizes = await Promise.race([request.sizes().catch(() => null), new Promise((resolve) => { setTimeout(resolve, 2_000, null); })]);
      return { endpoint, second: Math.round((at - from) / 1000), bytes: sizes?.responseBodySize ?? null };
    }));
    return { requests, blocked: blocked.filter(inWindow).map(({ name }) => name) };
  } finally {
    await browser.close();
  }
}

function groupBy(rows, keyOf) {
  const groups = new Map();
  for (const row of rows) groups.set(keyOf(row), [...(groups.get(keyOf(row)) ?? []), row]);
  return [...groups].sort(([a, one], [b, two]) => two.length - one.length || a.localeCompare(b));
}

function report({ requests, blocked }, { target, seconds, max }) {
  const perMinute = (count) => Math.round((count * 60 / seconds) * 10) / 10;
  console.log(`${target}: ${seconds} s, after ${SETTLE_MS / 1000} s to settle\n`);
  console.log('| Requests/min | Average size | Endpoint | At second |');
  console.log('| --- | --- | --- | --- |');
  for (const [endpoint, rows] of groupBy(requests, ({ endpoint }) => endpoint)) {
    const sizes = rows.map(({ bytes }) => bytes).filter((bytes) => bytes !== null);
    const size = sizes.length === 0 ? 'none' : `${(sizes.reduce((sum, bytes) => sum + bytes, 0) / sizes.length / 1024).toFixed(1)} KB`;
    console.log(`| ${perMinute(rows.length)} | ${size} | ${endpoint} | ${rows.map(({ second }) => second).join(', ')} |`);
  }
  const total = perMinute(requests.length);
  console.log(`| **${total}** | | **all** | |`);
  if (blocked.length > 0) {
    console.log('\nBlocked writes, not counted:');
    for (const [name, rows] of groupBy(blocked, (name) => name)) console.log(`- ${rows.length} × ${name}`);
  }
  if (max !== null && total >= max) {
    console.error(`\n${total} requests a minute; the limit is ${max}.`);
    return 1;
  }
  return 0;
}

try {
  const options = readOptions();
  process.exitCode = report(await measure(options), options);
} catch (error) {
  console.error(`measure-idle-tab: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 2;
}
