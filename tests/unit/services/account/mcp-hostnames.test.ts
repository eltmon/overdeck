import { describe, expect, it } from 'vitest';
import { RELAY_LABEL_RE } from '../../../../packages/contracts/src/mcp-relay.ts';
import {
  claimHostname,
  labelFromBytes,
  randomRelayLabel,
  releaseHostnamesForDevice,
} from '../../../../services/account/src/mcp-hostnames.ts';
import { dbOf, makeDeps, makeEnv, makeRc } from './helpers/harness.ts';

function setup() {
  const env = makeEnv();
  const deps = makeDeps({ now: Date.UTC(2026, 11, 3, 12) });
  const rc = makeRc({ env, deps });
  return { env, deps, rc, db: dbOf(env) };
}

/** A label source that returns the given labels in order. */
function labels(...values: string[]): () => string {
  let i = 0;
  return () => {
    const value = values[i] ?? values[values.length - 1] ?? '';
    i++;
    return value;
  };
}

describe('labelFromBytes (PAN-5490 D-7)', () => {
  it('maps zero bytes to a', () => {
    expect(labelFromBytes(new Uint8Array(12))).toBe('aaaaaaaaaaaa');
  });

  it('skips a first byte of 234 or more and maps the rest through the base32 alphabet', () => {
    const label = labelFromBytes(Uint8Array.from([250, 1, 31, ...new Array<number>(10).fill(0)]));
    expect(label).toBe('b7aaaaaaaaaa');
  });

  it('returns null when the bytes run out', () => {
    expect(labelFromBytes(new Uint8Array(5))).toBeNull();
  });

  it('randomRelayLabel always gives the relay label shape', () => {
    for (let i = 0; i < 500; i++) expect(randomRelayLabel()).toMatch(RELAY_LABEL_RE);
  });
});

describe('claimHostname (PAN-5490 W-3)', () => {
  it('is sticky: a second claim from the same device returns the same hostname', async () => {
    const { rc, deps } = setup();
    const first = await claimHostname(rc, 'u1', 'd1');
    const second = await claimHostname(rc, 'u1', 'd1');
    expect(first).toMatchObject({ ok: true, created: true });
    if (!first.ok || !second.ok) throw new Error('claim failed');
    expect(first.hostname.label).toMatch(RELAY_LABEL_RE);
    expect(first.hostname.hostname).toBe(`${first.hostname.label}.mcp.overdeck.ai`);
    expect(first.hostname.createdAt).toBe(deps.now());
    expect(second).toEqual({ ok: true, hostname: first.hostname, created: false });
  });

  it('retries a label another device holds', async () => {
    const { rc } = setup();
    await claimHostname(rc, 'u1', 'd1', labels('aaaaaaaaaaaa'));
    const result = await claimHostname(rc, 'u1', 'd2', labels('aaaaaaaaaaaa', 'bbbbbbbbbbbb'));
    expect(result).toMatchObject({ ok: true, created: true, hostname: { label: 'bbbbbbbbbbbb' } });
  });

  it('skips a label that is not allocatable', async () => {
    const { rc } = setup();
    const result = await claimHostname(rc, 'u1', 'd1', labels('relay', 'cccccccccccc'));
    expect(result).toMatchObject({ ok: true, created: true, hostname: { label: 'cccccccccccc' } });
  });

  it('stops at five active hostnames per account and frees a slot on release', async () => {
    const { rc, db } = setup();
    for (let i = 1; i <= 5; i++) expect(await claimHostname(rc, 'u1', `d${i}`)).toMatchObject({ ok: true, created: true });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM mcp_hostnames WHERE user_id = 'u1'").first<number>('n')).toBe(5);

    expect(await claimHostname(rc, 'u1', 'd6')).toEqual({ ok: false, error: 'hostname_limit' });
    expect(await claimHostname(rc, 'u2', 'e1')).toMatchObject({ ok: true, created: true });

    await releaseHostnamesForDevice(rc, 'd1').run();
    expect(await claimHostname(rc, 'u1', 'd6')).toMatchObject({ ok: true, created: true });
  });

  it('throws after five attempts that all hit a taken label', async () => {
    const { rc } = setup();
    await claimHostname(rc, 'u1', 'd1', labels('aaaaaaaaaaaa'));
    await expect(claimHostname(rc, 'u1', 'd2', labels('aaaaaaaaaaaa'))).rejects.toThrow('no free label after 5 attempts');
  });

  it('never allocates a released label again', async () => {
    const { rc } = setup();
    await claimHostname(rc, 'u1', 'd1', labels('aaaaaaaaaaaa'));
    await releaseHostnamesForDevice(rc, 'd1').run();
    const result = await claimHostname(rc, 'u1', 'd1', labels('aaaaaaaaaaaa', 'dddddddddddd'));
    expect(result).toMatchObject({ ok: true, created: true, hostname: { label: 'dddddddddddd' } });
  });
});
