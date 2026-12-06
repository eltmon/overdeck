/** PAN-6055: a CollectorContext built from fakes, for the plan-usage collector tests. */
import { vi, type Mock } from 'vitest';
import type { CollectorContext, FetchLike } from '../../collector.js';

export const COLLECTOR_TEST_NOW = Date.parse('2026-12-05T10:00:00.000Z');

export function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

export interface FakeCollectorContext extends CollectorContext {
  fetch: Mock<FetchLike>;
  readCredential: Mock<CollectorContext['readCredential']>;
  execFile: Mock<CollectorContext['execFile']>;
  resolveBinary: Mock<CollectorContext['resolveBinary']>;
}

export function fakeContext(overrides: Partial<FakeCollectorContext> = {}): FakeCollectorContext {
  return {
    now: () => COLLECTOR_TEST_NOW,
    signal: new AbortController().signal,
    fetch: vi.fn<FetchLike>(async () => jsonResponse({})),
    readCredential: vi.fn<CollectorContext['readCredential']>(async () => null),
    execFile: vi.fn<CollectorContext['execFile']>(async () => ({ code: 0, stdout: '{}', stderr: '' })),
    resolveBinary: vi.fn<CollectorContext['resolveBinary']>(async () => null),
    home: '/nonexistent-home',
    config: { claudePolling: true, refreshMinutes: 5, zaiSite: 'z.ai', access: {}, sources: [], warnPercent: 80, notify: true, autoContinue: true, snoozeLimited: false, fallbackModel: null, idleCompaction: 'on_return', preferredAccounts: { claude: null, codex: null }, modelPrices: {} },
    ...overrides,
  };
}

/** The URL and headers of the fake fetch's call `n` (0-based). */
export function fetchCall(ctx: FakeCollectorContext, n = 0): { url: string; headers: Record<string, string> } {
  const [input, init] = ctx.fetch.mock.calls[n]!;
  return { url: String(input), headers: (init?.headers ?? {}) as Record<string, string> };
}
