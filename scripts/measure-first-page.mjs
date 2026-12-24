#!/usr/bin/env node
/**
 * measure-first-page.mjs — how long the first page takes until its first rows,
 * and what it asks the server for until then (PAN-7369).
 *
 * Opens the page in its own headless Chromium with a new, empty profile per run.
 * It clicks nothing, and drops every request of the page that is not a read,
 * except the session mint, so it can run against the dashboard in use.
 *
 * Usage:
 *   node scripts/measure-first-page.mjs [--url URL] [--runs N] [--after-restart]
 */
import { execFileSync } from 'node:child_process'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'

const USAGE = `Usage: node scripts/measure-first-page.mjs [options]

  --url URL         Page to open (default: http://localhost:3011/command-deck/overdeck)
  --runs N          Number of page loads (default: 3)
  --after-restart   Wait until another process owns the port, then open the page at once
  --help            Print this text`

const ROWS = '[data-testid="pipeline-row"]'
const ROWS_TIMEOUT_MS = 120_000
/** After the rows: long enough for the last files and the reads of the rows. */
const SETTLE_MS = 3_000
const SESSION = '/api/dashboard/session'
const PAIR = ['/api/issues/resource-allocated', '/api/registered-projects']

function parseArgs(argv) {
  const options = { url: 'http://localhost:3011/command-deck/overdeck', runs: 3, afterRestart: false }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--url') options.url = new URL(argv[++i]).href
    else if (argv[i] === '--runs') options.runs = Number(argv[++i])
    else if (argv[i] === '--after-restart') options.afterRestart = true
    else if (argv[i] === '--help') { console.log(USAGE); process.exit(0) }
    else throw new Error(`Unknown argument: ${argv[i]}\n${USAGE}`)
  }
  if (!Number.isInteger(options.runs) || options.runs < 1) throw new Error('--runs needs a whole number above 0')
  return options
}

/** The process that listens on the port of `url`, or null while there is none. */
function portOwner(url) {
  const { port, protocol } = new URL(url)
  try {
    return execFileSync('lsof', ['-ti', `tcp:${port || (protocol === 'https:' ? 443 : 80)}`, '-sTCP:LISTEN'], { encoding: 'utf8' }).trim() || null
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('--after-restart needs lsof', { cause: error })
    return null
  }
}

async function waitForRestart(url) {
  const before = portOwner(url)
  if (!before) throw new Error(`Nothing listens at ${url} now, so a restart cannot be told apart`)
  console.log(`Waiting until another process than ${before} owns the port of ${url}`)
  for (;;) {
    const owner = portOwner(url)
    if (owner && owner !== before) return
    await delay(100)
  }
}

/** Runs in the page before its own scripts: only reads and the session mint leave the browser. */
function readsOnly(session) {
  const send = window.fetch
  window.fetch = (input, init) => {
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    const url = new URL(input instanceof Request ? input.url : input, location.href)
    if (method === 'GET' || method === 'HEAD' || url.pathname === session) return send(input, init)
    return Promise.reject(new TypeError(`measure-first-page dropped ${method} ${url.pathname}`))
  }
  navigator.sendBeacon = () => true
}

async function measure(browser, url) {
  const context = await browser.newContext({ ignoreHTTPSErrors: true })
  try {
    await context.addInitScript(readsOnly, SESSION)
    const page = await context.newPage()
    const start = performance.now()
    const at = () => Math.round(performance.now() - start)
    const requests = new Map()
    page.on('request', (request) => {
      const { pathname, origin } = new URL(request.url())
      if (origin !== new URL(url).origin) return
      requests.set(request, { path: pathname, asked: at(), answered: null })
    })
    const answered = (request) => {
      const entry = requests.get(request)
      if (entry) entry.answered = at()
    }
    page.on('requestfinished', answered)
    page.on('requestfailed', answered)

    const response = await page.goto(url, { waitUntil: 'commit', timeout: ROWS_TIMEOUT_MS })
    const html = await response.text()
    await page.locator(ROWS).first().waitFor({ state: 'visible', timeout: ROWS_TIMEOUT_MS })
    const rows = at()
    await delay(SETTLE_MS)

    const all = [...requests.values()]
    // Scripts and styles only: the count that the bundle decides, without fonts and pictures.
    const files = all.filter((entry) => /^\/assets\/.*\.(js|css)$/.test(entry.path))
    const named = new Set([...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((match) => match[1]))
    const wave = (entries) => ({ files: entries.length, end: Math.max(0, ...entries.map((entry) => entry.answered ?? Infinity)) })
    const api = all.filter((entry) => entry.path.startsWith('/api/'))
    const counts = new Map()
    for (const { path } of api) counts.set(path, (counts.get(path) ?? 0) + 1)
    return {
      rows,
      first: wave(files.filter((entry) => named.has(entry.path))),
      second: wave(files.filter((entry) => !named.has(entry.path) && entry.asked <= rows)),
      later: files.filter((entry) => !named.has(entry.path) && entry.asked > rows).length,
      apiBeforeRows: api.filter((entry) => entry.asked <= rows).length,
      apiAll: api.length,
      firstApi: Math.min(...api.map((entry) => entry.asked)),
      pair: PAIR.map((path) => ({ path, reads: api.filter((entry) => entry.path === path) })),
      hasSession: api.filter((entry) => entry.path.endsWith('/has-session')).length,
      repeated: [...counts].filter(([, count]) => count > 1).sort(([, a], [, b]) => b - a),
    }
  } finally {
    await context.close()
  }
}

function print(run, result) {
  console.log(`\nRun ${run}: first rows after ${result.rows} ms`)
  console.log(`  first wave:  ${result.first.files} files, all there after ${result.first.end} ms`)
  console.log(`  second wave: ${result.second.files} files, all there after ${result.second.end} ms (${result.later} more after the rows)`)
  console.log(`  API: first request after ${result.firstApi} ms, ${result.apiBeforeRows} requests until the rows, ${result.apiAll} until ${SETTLE_MS / 1000} s later, ${result.hasSession} of them has-session`)
  for (const { path, reads } of result.pair) {
    console.log(`  ${path}: ${reads.map((read) => `asked ${read.asked} ms, answered ${read.answered ?? 'never'}${read.answered === null ? '' : ' ms'}`).join('; ') || 'not asked'}`)
  }
  console.log(`  asked more than once: ${result.repeated.map(([path, count]) => `${path} x${count}`).join(', ') || 'none'}`)
}

const options = parseArgs(process.argv.slice(2))
const browser = await chromium.launch()
try {
  if (options.afterRestart) await waitForRestart(options.url)
  for (let run = 1; run <= options.runs; run++) print(run, await measure(browser, options.url))
} finally {
  await browser.close()
}
