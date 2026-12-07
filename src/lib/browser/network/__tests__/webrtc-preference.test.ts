import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ensureWebRtcPreference } from '../webrtc-preference.js';

// PAN-6047 D-3: the WebRTC preference of a linked partition.

let directory: string;
const preferences = () => JSON.parse(readFileSync(join(directory, 'Default', 'Preferences'), 'utf8')) as Record<string, unknown>;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'pan-6047-webrtc-'));
});
afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

describe('ensureWebRtcPreference', () => {
  it('creates Default/Preferences with the policy when the partition is new', async () => {
    await ensureWebRtcPreference(directory);
    expect(preferences()).toEqual({ webrtc: { ip_handling_policy: 'disable_non_proxied_udp' } });
  });

  it('keeps every existing key, webrtc ones included', async () => {
    mkdirSync(join(directory, 'Default'));
    writeFileSync(
      join(directory, 'Default', 'Preferences'),
      JSON.stringify({ profile: { name: 'Work' }, webrtc: { multiple_routes_enabled: false, ip_handling_policy: 'default' } }),
    );
    await ensureWebRtcPreference(directory);
    expect(preferences()).toEqual({
      profile: { name: 'Work' },
      webrtc: { multiple_routes_enabled: false, ip_handling_policy: 'disable_non_proxied_udp' },
    });
    expect(readdirSync(join(directory, 'Default')).sort()).toEqual(['Preferences']);
  });

  it('saves an unparsable file as Preferences.corrupt-<ms> and writes a fresh one', async () => {
    mkdirSync(join(directory, 'Default'));
    writeFileSync(join(directory, 'Default', 'Preferences'), '{not json');
    await ensureWebRtcPreference(directory, { now: () => 1_234 });
    expect(preferences()).toEqual({ webrtc: { ip_handling_policy: 'disable_non_proxied_udp' } });
    expect(readFileSync(join(directory, 'Default', 'Preferences.corrupt-1234'), 'utf8')).toBe('{not json');
  });
});
