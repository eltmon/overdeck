/**
 * PAN-6010 WI-7: the `display` block of the settings API — validation,
 * defaults, and a real save/load round trip against a temp OVERDECK_HOME.
 */
import { readFileSync, rmSync } from 'node:fs';
import { afterAll, describe, expect, it, vi } from 'vitest';

const { overdeckHome } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-api-display-home-'));
  fs.writeFileSync(
    path.join(home, 'config.yaml'),
    '# a comment the save must keep\nunrelated_key: keep-me\n',
    'utf8',
  );
  process.env.OVERDECK_HOME = home;
  return { overdeckHome: home };
});

import { loadSettingsApi, saveSettingsApi, validateSettingsApi, type ApiSettingsConfig } from '../settings-api.js';
import { invalidateDisplayConfig, readDisplayConfig } from '../currency/display-config.js';
import { displaySettingsFromConfig, validateDisplaySettings } from '../settings-api-display.js';

afterAll(() => {
  rmSync(overdeckHome, { recursive: true, force: true });
});

describe('validateDisplaySettings (ac1)', () => {
  it('rejects an invalid currency code', () => {
    const errors: string[] = [];
    validateDisplaySettings({ currency: 'EURO' }, errors);
    expect(errors.some((e) => e.includes('display.currency'))).toBe(true);
  });

  it('rejects an invalid locale', () => {
    const errors: string[] = [];
    validateDisplaySettings({ locale: 'not a locale!!' }, errors);
    expect(errors.some((e) => e.includes('display.locale'))).toBe(true);
  });

  it('accepts a valid currency and locale, and an empty (automatic) locale', () => {
    const errors: string[] = [];
    validateDisplaySettings({ currency: 'eur', locale: 'de-DE' }, errors);
    validateDisplaySettings({ currency: 'USD', locale: '' }, errors);
    expect(errors).toEqual([]);
  });

  it('is wired into validateSettingsApi', () => {
    const errors = validateSettingsApi({ display: { currency: 'EURO' } } as Partial<ApiSettingsConfig> as ApiSettingsConfig).errors;
    expect(errors.some((e) => e.includes('display.currency'))).toBe(true);
  });
});

describe('displaySettingsFromConfig (ac4)', () => {
  it('defaults to USD/automatic when there is no display block', () => {
    invalidateDisplayConfig();
    expect(displaySettingsFromConfig()).toEqual({ currency: 'USD', locale: '' });
  });
});

describe('saveSettingsApi — display round trip (ac2, ac3)', () => {
  it('persists an upper-cased currency and the locale, keeping unrelated keys and comments', async () => {
    const current = loadSettingsApi();
    await saveSettingsApi({ ...current, display: { currency: 'eur', locale: 'de-DE' } });

    const yaml = readFileSync(`${overdeckHome}/config.yaml`, 'utf8');
    expect(yaml).toContain('a comment the save must keep');
    expect(yaml).toContain('unrelated_key: keep-me');
    expect(yaml).toMatch(/display:\s*\n\s*currency: EUR\s*\n\s*locale: de-DE/);

    expect(readDisplayConfig()).toEqual({ currency: 'EUR', locale: 'de-DE' });
    expect(loadSettingsApi().display).toEqual({ currency: 'EUR', locale: 'de-DE' });
  });
});
