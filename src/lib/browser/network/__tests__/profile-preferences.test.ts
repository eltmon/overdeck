import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { dropPushSubscriptions } from '../profile-preferences.js';

// PAN-8201 D-2: stored web push subscriptions leave the profile before a launch.

let directory: string;
let file: string;
const preferences = () => JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
const write = (text: string) => {
  mkdirSync(join(directory, 'Default'), { recursive: true });
  writeFileSync(file, text);
};

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'pan-8201-preferences-'));
  file = join(directory, 'Default', 'Preferences');
});
afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

describe('dropPushSubscriptions', () => {
  it('removes the subscriptions and keeps every other key, the safebrowsing one included', async () => {
    write(
      JSON.stringify({
        gcm: { push_messaging_application_id_map: { 'wp:https://a.test/#1': 'sender' }, product_category_for_subtypes: 'x' },
        profile: { name: 'Work' },
        safebrowsing: { enabled: true, enhanced: false },
      }),
    );
    await dropPushSubscriptions(directory);
    expect(preferences()).toEqual({
      gcm: { product_category_for_subtypes: 'x' },
      profile: { name: 'Work' },
      safebrowsing: { enabled: true, enhanced: false },
    });
    expect(readdirSync(join(directory, 'Default'))).toEqual(['Preferences']);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it.each([
    ['an unreadable file', '{not json'],
    ['a file without gcm', '{ "profile": { "name": "Work" } }'],
    ['an empty map', '{ "gcm": { "push_messaging_application_id_map": {} } }'],
    ['no map', '{ "gcm": { "other": 1 } }'],
  ])('leaves %s as it is', async (_name, text) => {
    write(text);
    await dropPushSubscriptions(directory);
    expect(readFileSync(file, 'utf8')).toBe(text);
    expect(readdirSync(join(directory, 'Default'))).toEqual(['Preferences']);
  });

  it('writes nothing when there is no file', async () => {
    await dropPushSubscriptions(directory);
    expect(readdirSync(directory)).toEqual([]);
  });
});
