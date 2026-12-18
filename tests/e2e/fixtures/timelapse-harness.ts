/**
 * Shared harness for the @overdeck/timelapse browser specs (PAN-6668).
 *
 * The page loads only the built IIFE bundle and exposes a deterministic
 * synthetic dataset as `window.fixture`. Each spec mounts the player itself
 * through page.evaluate with its own options, so specs never edit this file.
 * The harness never builds the bundle (D26): the root build and pretest
 * scripts run `npm run build:timelapse` first.
 */

import { existsSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { TimelapseData, TimelapseEvent } from '../../../packages/timelapse/src/core/schema.js';

export const PLAYER_BUNDLE = join(process.cwd(), 'packages/timelapse/dist/timelapse.global.js');

/** Chromium flags that keep WebGL2 available on GPU-less hosts (SwiftShader). */
export const CHROMIUM_ARGS = ['--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'];

export function assertPlayerBuilt(): void {
  if (!existsSync(PLAYER_BUNDLE)) throw new Error(`${PLAYER_BUNDLE} is missing. Run npm run build:timelapse first.`);
}

/** mulberry32: a small seeded PRNG so the fixture is the same on every run. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const FIXTURE_DIRECTORIES = [
  'src', 'src/core', 'src/core/model', 'src/core/render', 'src/node', 'src/cli', 'src/ui', 'src/ui/controls',
  'src/ui/panels', 'src/ui/panels/legend', 'docs', 'docs/guide', 'docs/api', 'tests', 'tests/unit', 'tests/e2e',
  'tests/e2e/fixtures', 'scripts', 'scripts/release', 'packages', 'packages/a', 'packages/a/lib', 'packages/b',
  'packages/b/lib', 'assets', 'assets/icons', 'assets/fonts', 'config', '.github', '.github/workflows',
] as const;

export const FIXTURE_MODELS = ['opus', 'sonnet', 'haiku'] as const;
export const FIXTURE_START = Date.UTC(2026, 0, 5) / 1000;
const DAY = 86_400;
const EXTENSIONS = ['ts', 'md', 'json', 'css', 'tsx'];
const AUTHORS = ['Ada', 'Grace', 'Linus'];

/** 400 files in 30 directories over 60 days, 3 milestones, a markers and a heat track, model attributes per commit. */
export function makeFixtureData(): TimelapseData {
  const next = random(6668);
  // Directories appear over time, as in a real repository: file i lives in directory floor(i * 30 / 400).
  const files = Array.from(
    { length: 400 },
    (_, i) => `${FIXTURE_DIRECTORIES[Math.floor((i * FIXTURE_DIRECTORIES.length) / 400)]}/f${i}.${EXTENSIONS[i % EXTENSIONS.length]}`,
  );
  const events: TimelapseEvent[] = [];
  const attributes: Record<string, Record<string, string>> = {};
  const alive: string[] = [];
  let added = 0;
  for (let c = 0; c < 120; c++) {
    const t = FIXTURE_START + Math.floor(c / 2) * DAY + (c % 2) * 3600 * 7;
    const commit = `c${String(c).padStart(4, '0')}`;
    const author = AUTHORS[c % AUTHORS.length];
    attributes[commit] = { model: FIXTURE_MODELS[c % FIXTURE_MODELS.length] };
    const push = (path: string, action: TimelapseEvent['action']): void => {
      events.push({ t, path, action, author, commit });
    };
    const adds = c % 3 === 0 ? 4 : 3; // 40 * 4 + 80 * 3 = 400 adds, spread over all 60 days
    for (let k = 0; k < adds && added < files.length; k++) {
      push(files[added], 'A');
      alive.push(files[added]);
      added += 1;
    }
    for (let k = 0; k < 3 && alive.length > 0; k++) push(alive[Math.floor(next() * alive.length)], 'M');
    if (c % 8 === 7 && alive.length > 20) {
      const victim = alive.splice(Math.floor(next() * alive.length), 1)[0];
      push(victim, 'D');
    }
  }
  // Merge duplicate (t, path) events inside one commit: keep the first.
  const seen = new Set<string>();
  const unique = events.filter((e) => {
    const key = `${e.commit}|${e.path}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return {
    schemaVersion: 1,
    meta: { title: 'Fixture', ref: 'fixture', refDate: FIXTURE_START + 60 * DAY, source: 'fixture' },
    events: unique,
    milestones: [
      { t: FIXTURE_START + 10 * DAY, label: 'Alpha' },
      { t: FIXTURE_START + 30 * DAY, label: 'Beta' },
      { t: FIXTURE_START + 50 * DAY, label: 'Gamma' },
    ],
    tracks: [
      {
        id: 'releases',
        label: 'Releases',
        kind: 'markers',
        points: [
          { t: FIXTURE_START + 5 * DAY, label: 'v0.1' },
          { t: FIXTURE_START + 25 * DAY, label: 'v0.2', color: '#22c55e' },
          { t: FIXTURE_START + 45 * DAY, label: 'v0.3' },
        ],
      },
      {
        id: 'cost',
        label: 'Cost per day',
        kind: 'heat',
        points: Array.from({ length: 20 }, (_, i) => ({ t: FIXTURE_START + i * 3 * DAY, value: 1 + (i % 7), label: `$${1 + (i % 7)}` })),
      },
    ],
    attributes,
  };
}

const PAGE = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>timelapse harness</title>
<style>html,body{margin:0;height:100%;background:#0a0a0f}#app{width:100vw;height:100vh}</style></head>
<body><div id="app"></div>
<script src="/timelapse.global.js"></script>
<script>window.fixture = JSON.parse(document.getElementById('fixture-data').textContent);</script>
</body></html>`;

export interface Harness {
  url: string;
  close(): Promise<void>;
}

/** Serves the harness page, the player bundle and the fixture on 127.0.0.1. */
export async function serveHarness(): Promise<Harness> {
  assertPlayerBuilt();
  const bundle = readFileSync(PLAYER_BUNDLE, 'utf8');
  const fixture = JSON.stringify(makeFixtureData()).replace(/</g, '\\u003c');
  const page = PAGE.replace(
    '<script>window.fixture',
    `<script type="application/json" id="fixture-data">${fixture}</script>\n<script>window.fixture`,
  );
  const server: Server = createServer((req, res) => {
    if (req.url === '/timelapse.global.js') {
      res.setHeader('content-type', 'text/javascript; charset=utf-8');
      res.end(bundle);
      return;
    }
    if (req.url === '/' || req.url?.startsWith('/?')) {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(page);
      return;
    }
    res.statusCode = 404;
    res.end('not found');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
