/**
 * PAN-6056 WI-10: GET /api/costs/summary and readLocalUsage sum effective
 * cost (read-time price overrides), never rewriting events.jsonl.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { home } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-6056-summary-pricing-'));
  process.env.HOME = dir;
  process.env.OVERDECK_HOME = path.join(dir, '.overdeck');
  return { home: dir };
});

const litellm = vi.hoisted(() => ({ ensure: vi.fn(async () => undefined) }));
vi.mock('../../../../lib/costs/litellm-prices.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/costs/litellm-prices.js')>()),
  ensureLiteLlmPrices: litellm.ensure,
}));

import { invalidatePlanUsageConfig } from '../../../../lib/plan-usage/config.js';
import { readLocalUsage } from '../../../../lib/costs/request-digest.js';

const DAY = 24 * 60 * 60 * 1000;
const archive = join(home, '.overdeck', 'costs', 'events.jsonl');
const configPath = join(home, '.overdeck', 'config.yaml');

function line(ageMs: number | null, model: string, provider: string, input: number, output: number, cost: number, requestId: string): string {
  return JSON.stringify({
    ...(ageMs === null ? {} : { ts: new Date(Date.now() - ageMs).toISOString() }),
    type: 'cost', agentId: 'agent-pan-1', issueId: 'PAN-1', sessionType: 'work',
    provider, model, input, output, cacheRead: 0, cacheWrite: 0, cost, requestId,
  });
}

function writeArchive(): void {
  mkdirSync(join(home, '.overdeck', 'costs'), { recursive: true });
  const content = [
    line(DAY, 'claude-sonnet-4-6', 'anthropic', 1_000_000, 0, 3, 'r1'),
    line(DAY, 'claude-sonnet-4-6', 'anthropic', 1_000_000, 0, 3, 'r1'), // duplicate request id: counted, as before
    line(2 * DAY, 'gpt-5.5', 'openai', 0, 100_000, 3, 'r2'),
    line(10 * DAY, 'claude-sonnet-4-6', 'anthropic', 2_000_000, 0, 6, 'r3'),
    line(45 * DAY, 'claude-sonnet-4-6', 'anthropic', 1_000_000, 0, 3, 'r4'),
    line(null, 'claude-sonnet-4-6', 'anthropic', 1_000_000, 0, 3, 'r5'),
    line(DAY, 'future-model-x', 'custom', 500, 0, 0, 'r6'),
  ].join('\n') + '\n';
  // PAN-6894: the summary route's ledger keys on inode, not just size; write
  // to a temp file and rename over the archive so a rewrite is always seen,
  // even when the new content happens to be the same size as the old.
  const tmp = `${archive}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, archive);
}

function sha(): string {
  return createHash('sha256').update(readFileSync(archive)).digest('hex');
}

type SummaryWindow = { totalCost: number; totalTokens: number; entryCount: number; byModel: Record<string, number> };
type SummaryResponse = { project: string | null; today: SummaryWindow; week: SummaryWindow; month: SummaryWindow };

async function summary(project?: string): Promise<SummaryResponse> {
  const { costsRouteLayer } = await import('../costs.js');
  const url = project ? `http://localhost/api/costs/summary?project=${project}` : 'http://localhost/api/costs/summary';
  const req = HttpServerRequest.fromWeb(new Request(url));
  const response = await Effect.runPromise(
    Effect.scoped(Effect.flatMap(HttpRouter.toHttpEffect(costsRouteLayer), (app) =>
      Effect.provideService(app, HttpServerRequest.HttpServerRequest, req))),
  );
  const body = response.body as { body?: Uint8Array };
  return JSON.parse(new TextDecoder().decode(body.body));
}

beforeEach(() => {
  writeArchive();
  rmSync(configPath, { force: true });
  invalidatePlanUsageConfig();
  litellm.ensure.mockClear();
});

afterEach(() => {
  invalidatePlanUsageConfig();
});

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('GET /api/costs/summary effective cost (PAN-6056)', () => {
  it('equals the sum of stored cost with no overrides', async () => {
    const result = await summary();
    // week: r1 ×2 (6) + r2 (3) + r5 without ts (3) + r6 (0)
    expect(result.week.totalCost).toBe(12);
    // month adds r3 (6); r4 is older than 30 days
    expect(result.month.totalCost).toBe(18);
  });

  it('reprices a model with an override without touching events.jsonl', async () => {
    const before = sha();
    mkdirSync(join(home, '.overdeck'), { recursive: true });
    writeFileSync(configPath, 'usage:\n  model_prices:\n    claude-sonnet-4-6: { input: 6, output: 15 }\n');
    invalidatePlanUsageConfig();

    const result = await summary();
    // three week sonnet events of 1M input tokens each rise from $3 to $6
    expect(result.week.totalCost).toBe(12 + 3 * 3);
    expect(result.week.byModel['claude-sonnet-4-6']).toBe(18);
    expect(sha()).toBe(before);

    const local = await readLocalUsage(Date.now());
    expect(local.windows.week.totalCost).toBe(result.week.totalCost);
    expect(local.windows.month.totalCost).toBe(result.month.totalCost);
  });

  it('asks for LiteLLM prices when an unpriced event is read', async () => {
    await summary();
    expect(litellm.ensure).toHaveBeenCalled();
  });

  it('scopes to a project and answers zeros for a prefix with no events', async () => {
    const unscoped = await summary();
    const pan = await summary('pan');
    // Every fixture line is PAN-1, so the scoped answer equals the unscoped one.
    expect(pan.project).toBe('PAN');
    expect(pan.week.totalCost).toBe(unscoped.week.totalCost);

    const zzz = await summary('ZZZ');
    expect(zzz.today).toEqual({ totalCost: 0, totalTokens: 0, entryCount: 0, byModel: {} });
    expect(zzz.week).toEqual({ totalCost: 0, totalTokens: 0, entryCount: 0, byModel: {} });
    expect(zzz.month).toEqual({ totalCost: 0, totalTokens: 0, entryCount: 0, byModel: {} });
  });
});
