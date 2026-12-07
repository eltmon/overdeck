/**
 * PAN-5496 W-3: one Certificate Transparency run. Real files in a temporary directory;
 * injected crt.sh lookups and activity emitter, so nothing reaches the network.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ActivityEmitOutcome, EmitActivityOptions } from '../../../../../src/lib/activity-logger.js';
import { recordIssuedCertificate } from '../../../../../src/lib/mcp/relay/cert-store.js';
import type { CtLogEntry, CtLookup } from '../../../../../src/lib/mcp/relay/ct-log.js';
import { CT_WATCH_FILE, readCtWatchState, readRelayCtAlert, writeCtWatchState } from '../../../../../src/lib/mcp/relay/ct-state.js';
import { runCtCheck, type CtWatchDeps } from '../../../../../src/lib/mcp/relay/ct-watch.js';

const HOST = 'abcdefghijk2.mcp.overdeck.ai';
const OTHER_HOST = 'bcdefghijkl2.mcp.overdeck.ai';
const WILDCARD = '*.mcp.overdeck.ai';
const NOW = Date.parse('2026-12-06T10:00:00.000Z');
const OWN_SERIAL = '1eee6aabb521d5e14fc315fd9985690';

function entry(serial: string, names: string[] = [HOST], notAfter = '2027-03-01T00:00:00.000Z'): CtLogEntry {
  return { serial, issuer: "C=US, O=Let's Encrypt, CN=R11", names, notBefore: '2026-12-01T00:00:00.000Z', notAfter, crtShId: 77 };
}

let root: string;
let dir: string;
let answers: Record<string, CtLookup>;
let emitOutcome: ActivityEmitOutcome;
let lookup: ReturnType<typeof vi.fn<(name: string) => Promise<CtLookup>>>;
let emit: ReturnType<typeof vi.fn<(entry: EmitActivityOptions & { id: string }) => Promise<ActivityEmitOutcome>>>;
let log: ReturnType<typeof vi.fn<(line: string) => void>>;

function deps(): CtWatchDeps {
  return { hostname: HOST, dir, lookup, emit, log, now: () => NOW };
}

async function recordOwn(hostname: string, serial: string): Promise<void> {
  await recordIssuedCertificate(dir, {
    hostname,
    serial,
    notBefore: '2026-12-01T00:00:00.000Z',
    notAfter: '2027-03-01T00:00:00.000Z',
    ca: 'acme-v02.api.letsencrypt.org',
    obtainedAt: '2026-12-01T00:05:00.000Z',
  });
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ct-watch-'));
  dir = join(root, 'mcp-relay');
  answers = { [HOST]: { ok: true, entries: [] }, [WILDCARD]: { ok: true, entries: [] } };
  emitOutcome = 'appended';
  lookup = vi.fn(async (name: string) => answers[name] ?? { ok: true, entries: [] });
  emit = vi.fn(async () => emitOutcome);
  log = vi.fn();
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('runCtCheck', () => {
  it('treats an own certificate with a leading-zero crt.sh serial as known', async () => {
    await recordOwn(HOST, OWN_SERIAL);
    answers[HOST] = { ok: true, entries: [entry('01eee6aabb521d5e14fc315fd9985690')] };
    expect(await runCtCheck(deps())).toBe('clean');
    expect(emit).not.toHaveBeenCalled();
    expect(lookup.mock.calls.map(([name]) => name)).toEqual([HOST, WILDCARD]);
    expect(await readCtWatchState(dir, HOST)).toEqual({ hostname: HOST, checkedAt: new Date(NOW).toISOString(), unknown: [] });
    expect(log).toHaveBeenCalledWith('ct=clean');
  });

  it('reports an unknown certificate for the hostname once, across runs', async () => {
    await recordOwn(HOST, OWN_SERIAL);
    answers[HOST] = { ok: true, entries: [entry(OWN_SERIAL), entry('4a3f')] };
    expect(await runCtCheck(deps())).toBe('alert');
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0][0]).toMatchObject({
      id: `mcp-relay-ct:${HOST}:4a3f`,
      source: 'dashboard',
      level: 'error',
      link: '/settings/anywhere',
      desktop: true,
    });
    expect(JSON.parse(emit.mock.calls[0][0].details ?? '{}')).toMatchObject({ hostname: HOST, serial: '4a3f', crtShId: 77 });
    expect(log).toHaveBeenCalledWith('ct=alert unknown=1');

    expect(await runCtCheck(deps())).toBe('alert');
    expect(emit).toHaveBeenCalledTimes(1);
    const state = await readCtWatchState(dir, HOST);
    expect(state.unknown).toEqual([expect.objectContaining({ serial: '4a3f', reported: true, firstSeenAt: new Date(NOW).toISOString() })]);
  });

  it('reports a zone-wildcard certificate from the second query', async () => {
    answers[WILDCARD] = { ok: true, entries: [entry('bb01', [WILDCARD])] };
    expect(await runCtCheck(deps())).toBe('alert');
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0][0].id).toBe(`mcp-relay-ct:${HOST}:bb01`);
  });

  it('ignores a row for an unrelated name', async () => {
    answers[WILDCARD] = { ok: true, entries: [entry('cc02', [OTHER_HOST])] };
    expect(await runCtCheck(deps())).toBe('clean');
    expect(emit).not.toHaveBeenCalled();
  });

  it('does not treat a serial recorded for another hostname as known', async () => {
    await recordOwn(OTHER_HOST, '4a3f');
    answers[HOST] = { ok: true, entries: [entry('4a3f')] };
    expect(await runCtCheck(deps())).toBe('alert');
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it('keeps an unreported element and emits it again on the next run', async () => {
    answers[HOST] = { ok: true, entries: [entry('4a3f')] };
    emitOutcome = 'failed';
    expect(await runCtCheck(deps())).toBe('alert');
    expect((await readCtWatchState(dir, HOST)).unknown[0].reported).toBe(false);

    emitOutcome = 'duplicate';
    answers[HOST] = { ok: true, entries: [] };
    expect(await runCtCheck(deps())).toBe('alert');
    expect(emit).toHaveBeenCalledTimes(2);
    expect((await readCtWatchState(dir, HOST)).unknown).toEqual([expect.objectContaining({ serial: '4a3f', reported: true })]);
  });

  it.each([HOST, WILDCARD])('changes nothing when the %s lookup fails', async (failing) => {
    answers[HOST] = { ok: true, entries: [entry('4a3f')] };
    await writeCtWatchState(dir, { hostname: HOST, checkedAt: '2026-12-05T10:00:00.000Z', unknown: [] });
    const before = await readFile(join(dir, CT_WATCH_FILE), 'utf8');
    answers[failing] = { ok: false, reason: 'http_status', detail: 'status 502' };
    expect(await runCtCheck(deps())).toBe('failed');
    expect(emit).not.toHaveBeenCalled();
    expect(await readFile(join(dir, CT_WATCH_FILE), 'utf8')).toBe(before);
    expect(log).toHaveBeenCalledWith('ct=failed reason=http_status');
  });

  it('reports an expired unknown certificate once but does not alert', async () => {
    answers[HOST] = { ok: true, entries: [entry('dd', [HOST], '2026-11-01T00:00:00.000Z')] };
    expect(await runCtCheck(deps())).toBe('clean');
    expect(emit).toHaveBeenCalledTimes(1);
    expect((await readCtWatchState(dir, HOST)).unknown).toHaveLength(1);
  });
});

describe('the shared address certificate (PAN-6240 D-20)', () => {
  it.each([
    ['only mcp.overdeck.ai', ['mcp.overdeck.ai']],
    ['mcp-relay.overdeck.ai and mcp.overdeck.ai', ['mcp-relay.overdeck.ai', 'mcp.overdeck.ai']],
  ])('is not an unknown certificate for this machine when it names %s', async (_name, names) => {
    answers[HOST] = { ok: true, entries: [entry('dd03', names)] };
    answers[WILDCARD] = { ok: true, entries: [entry('dd04', names)] };
    expect(await runCtCheck(deps())).toBe('clean');
    expect(emit).not.toHaveBeenCalled();
    expect((await readCtWatchState(dir, HOST)).unknown).toEqual([]);
    expect(await readRelayCtAlert(dir, HOST, NOW)).toBe(false);
  });
});
