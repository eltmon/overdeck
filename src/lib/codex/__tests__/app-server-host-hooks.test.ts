import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CodexHostHookReview, HOOKS_LIST_RETRY_MS, hooksNeedingReview } from '../app-server-host-hooks.js';
import { readCodexHookState } from '../hook-trust.js';

const HOOK = '/repo/.codex/hooks.json:stop:0:0';

function hook(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key: HOOK,
    eventName: 'stop',
    handlerType: 'command',
    command: 'impeccable hook',
    sourcePath: '/repo/.codex/hooks.json',
    source: 'project',
    displayOrder: 0,
    enabled: true,
    isManaged: false,
    currentHash: 'sha256:current',
    trustStatus: 'untrusted',
    ...overrides,
  };
}

function hooksList(...hooks: Record<string, unknown>[]): unknown {
  return { data: [{ cwd: '/repo', hooks, warnings: [], errors: [] }] };
}

describe('Codex hooks review in the app-server host (PAN-6975)', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'pan-host-hooks-')); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('keeps only enabled, unmanaged hooks that are untrusted or modified', () => {
    const hooks = hooksNeedingReview(hooksList(
      hook(),
      hook({ key: 'a:pre:0:0', trustStatus: 'modified' }),
      hook({ key: 'b:pre:0:0', trustStatus: 'trusted' }),
      hook({ key: 'c:pre:0:0', trustStatus: 'managed', isManaged: true }),
      hook({ key: 'd:pre:0:0', enabled: false }),
    ));
    expect(hooks.map(h => [h.key, h.trustStatus])).toEqual([[HOOK, 'untrusted'], ['a:pre:0:0', 'modified']].sort((x, y) => x[0]!.localeCompare(y[0]!)));
  });

  it('raises one review for one untrusted hook, and Trust writes its hash to both configs', async () => {
    const operatorConfig = join(dir, 'operator.toml');
    writeFileSync(operatorConfig, '# operator\nmodel = "gpt-5"\n');
    const request = vi.fn(async (method: string) => (method === 'hooks/list' ? hooksList(hook()) : { status: 'ok' }));
    const review = new CodexHostHookReview({
      rpc: () => ({ request }),
      cwd: () => '/repo',
      codexHome: () => join(dir, 'agent-home'),
      operatorConfigPath: () => operatorConfig,
    });

    await review.refresh();
    const current = review.current();
    expect(current?.hooks).toHaveLength(1);
    expect(request).toHaveBeenCalledWith('hooks/list', { cwds: ['/repo'] });

    const result = await review.answer({ decision: 'trust', reviewId: current!.id });

    expect(result).toEqual({ status: 200, body: { ok: true, decision: 'trust', trusted: 1 } });
    expect(request).toHaveBeenCalledWith('config/batchWrite', {
      edits: [{ keyPath: 'hooks.state', mergeStrategy: 'upsert', value: { [HOOK]: { trusted_hash: 'sha256:current' } } }],
      reloadUserConfig: true,
    });
    expect(readCodexHookState(operatorConfig)).toEqual({ [HOOK]: { trusted_hash: 'sha256:current' } });
  });

  it('refuses an answer for a different set of hooks and never trusts by itself', async () => {
    const request = vi.fn(async () => hooksList(hook()));
    const review = new CodexHostHookReview({ rpc: () => ({ request }), cwd: () => '/repo', codexHome: () => undefined, writeOperatorTrust: vi.fn() });
    await review.refresh();

    expect((await review.answer({ decision: 'trust', reviewId: 'stale' })).status).toBe(409);
    expect((await review.answer({ decision: 'maybe', reviewId: review.current()!.id })).status).toBe(400);
    expect(request.mock.calls.map(call => (call as unknown[])[0])).toEqual(['hooks/list']);
  });

  it('Run without these hooks hides that exact review until the hooks change', async () => {
    let hooks = [hook()];
    const request = vi.fn(async () => hooksList(...hooks));
    const writeOperatorTrust = vi.fn();
    const review = new CodexHostHookReview({ rpc: () => ({ request }), cwd: () => '/repo', codexHome: () => undefined, writeOperatorTrust });
    await review.refresh();

    expect((await review.answer({ decision: 'skip', reviewId: review.current()!.id })).body).toEqual({ ok: true, decision: 'skip' });
    await review.refresh();
    expect(review.current()).toBeUndefined();

    hooks = [hook({ currentHash: 'sha256:changed', trustStatus: 'modified' })];
    await review.refresh();
    expect(review.current()?.hooks[0]?.trustStatus).toBe('modified');
    expect(writeOperatorTrust).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalledWith('config/batchWrite', expect.anything());
  });

  it('reports a failed operator config write and keeps the per-conversation trust', async () => {
    const request = vi.fn(async (method: string) => (method === 'hooks/list' ? hooksList(hook()) : { status: 'ok' }));
    const review = new CodexHostHookReview({
      rpc: () => ({ request }),
      cwd: () => '/repo',
      codexHome: () => join(dir, 'agent-home'),
      operatorConfigPath: () => join(dir, 'operator.toml'),
      writeOperatorTrust: vi.fn(async () => { throw new Error('does not parse'); }),
    });
    await review.refresh();

    const result = await review.answer({ decision: 'trust', reviewId: review.current()!.id });

    expect(result.status).toBe(200);
    expect(result.body['operatorConfigError']).toBe('does not parse');
  });

  it('retries a failed first hooks/list read from status reads, at most every 30 s', async () => {
    let now = 1_000;
    let fail = true;
    const request = vi.fn(async () => {
      if (fail) throw new Error('not ready');
      return hooksList(hook());
    });
    const review = new CodexHostHookReview({ rpc: () => ({ request }), cwd: () => '/repo', codexHome: () => undefined, now: () => now });

    expect(review.current()).toBeUndefined();
    await review.refresh();
    expect(request).toHaveBeenCalledTimes(1);

    fail = false;
    now += HOOKS_LIST_RETRY_MS - 1;
    review.current();
    expect(request).toHaveBeenCalledTimes(1);

    now += 1;
    review.current();
    await review.refresh();
    expect(request).toHaveBeenCalledTimes(2);
    expect(review.current()?.hooks).toHaveLength(1);
  });

  it('has no review on a manager without request (older hosts and fakes)', async () => {
    const review = new CodexHostHookReview({ rpc: () => ({}), cwd: () => '/repo', codexHome: () => undefined });
    await review.refresh();
    expect(review.current()).toBeUndefined();
  });
});
