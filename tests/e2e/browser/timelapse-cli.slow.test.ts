/**
 * PAN-6668 WI-13: the overdeck-timelapse CLI end to end. It runs the bin on
 * a temporary git repository, then opens the written index.html from
 * file:// in headless Chromium and checks that it draws and makes no
 * network request.
 *
 * Run: VITEST_INCLUDE_SLOW=1 npx vitest run --configLoader runner tests/e2e/browser/timelapse-cli.slow.test.ts
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser } from 'playwright';
import { TempRepo } from '../../../packages/timelapse/src/__tests__/helpers/temp-repo.js';
import { CHROMIUM_ARGS, assertPlayerBuilt } from '../fixtures/timelapse-harness.js';

const run = promisify(execFile);
const BIN = join(process.cwd(), 'packages/timelapse/bin/overdeck-timelapse.mjs');

let browser: Browser;
let repo: TempRepo;
let outDir: string;

beforeAll(async () => {
  assertPlayerBuilt();
  if (!existsSync(join(process.cwd(), 'packages/timelapse/dist/cli.js'))) throw new Error('packages/timelapse/dist/cli.js is missing. Run npm run build:timelapse first.');
  repo = new TempRepo();
  for (let c = 0; c < 6; c++) {
    for (let f = 0; f < 5; f++) repo.write(`dir${c % 3}/sub${f % 2}/file${c}-${f}.ts`, `content ${c} ${f}`);
    repo.commit(`commit ${c}`, { seconds: 86_400, author: c % 2 === 0 ? 'Ada' : 'Grace' });
  }
  repo.write('node_modules/skip.js', 'skip');
  repo.write('captions.txt', '');
  repo.commit('vendored');
  outDir = mkdtempSync(join(tmpdir(), 'timelapse-cli-out-'));
  browser = await chromium.launch({ args: CHROMIUM_ARGS });
}, 120_000);

afterAll(async () => {
  await browser?.close();
  repo?.remove();
  if (outDir) rmSync(outDir, { recursive: true, force: true });
});

describe('overdeck-timelapse build (PAN-6668 WI-13)', { timeout: 60_000 }, () => {
  it('writes the data file and a page that draws from file:// with no network requests', async () => {
    const { stdout } = await run(process.execPath, [BIN, 'build', repo.dir, '--out', outDir, '--author', 'Grace=G. H.', '--title', 'CLI test']);
    expect(stdout).toContain('timelapse.json');
    expect(stdout).toContain('index.html');
    const data = JSON.parse(readFileSync(join(outDir, 'timelapse.json'), 'utf8')) as { format: string; authors: string[]; paths: string[] };
    expect(data.format).toBe('overdeck-timelapse-packed');
    expect([...data.authors].sort()).toEqual(['Ada', 'G. H.', 'Test Author']);
    expect(data.paths.some((p) => p.startsWith('node_modules/'))).toBe(false);

    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    const requests: string[] = [];
    page.on('request', (request) => requests.push(request.url()));
    await page.goto(`${pathToFileURL(join(outDir, 'index.html')).href}#debug`);
    await page.waitForFunction(() => Boolean((window as any).__tlDebug));
    const pixels = await page.evaluate(() => {
      const w = window as unknown as Record<string, any>;
      w.__tl.seek(w.__tl.getStats().endT);
      return w.__tlDebug.drawAndRead().nonBackgroundPixels as number;
    });
    expect(pixels).toBeGreaterThan(0);
    expect(await page.title()).toBe('CLI test');
    expect(requests.every((url) => url.startsWith('file:'))).toBe(true);
    await page.close();
  });

  it('exits 2 with usage text on a usage error', async () => {
    const failure = await run(process.execPath, [BIN, 'build']).then(
      () => null,
      (error: { code?: number; stderr?: string }) => error,
    );
    expect(failure?.code).toBe(2);
    expect(failure?.stderr).toContain('Usage: overdeck-timelapse build');
  });

  it('exits 1 when the repository cannot be read', async () => {
    const failure = await run(process.execPath, [BIN, 'build', join(outDir, 'not-a-repo'), '--out', join(outDir, 'x')]).then(
      () => null,
      (error: { code?: number; stderr?: string }) => error,
    );
    expect(failure?.code).toBe(1);
    expect(failure?.stderr).toContain('overdeck-timelapse:');
  });
});
