import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { invalidateDisplayConfig, readDisplayConfig } from '../display-config.js';

let home: string;
let previousHome: string | undefined;

function configPath(): string {
  return join(home, 'config.yaml');
}

beforeEach(() => {
  previousHome = process.env.OVERDECK_HOME;
  home = mkdtempSync(join(tmpdir(), 'display-config-home-'));
  process.env.OVERDECK_HOME = home;
  invalidateDisplayConfig();
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
  invalidateDisplayConfig();
});

describe('readDisplayConfig', () => {
  it('reads currency and locale from the display block', () => {
    writeFileSync(configPath(), 'display:\n  currency: eur\n  locale: de-DE\n');
    expect(readDisplayConfig()).toEqual({ currency: 'eur', locale: 'de-DE' });
  });

  it('returns nulls when config.yaml does not exist', () => {
    expect(readDisplayConfig()).toEqual({ currency: null, locale: null });
  });

  it('returns nulls when config.yaml has no display block', () => {
    writeFileSync(configPath(), 'dashboard:\n  require_token_mint: true\n');
    expect(readDisplayConfig()).toEqual({ currency: null, locale: null });
  });

  it('treats an empty locale as null (automatic)', () => {
    writeFileSync(configPath(), "display:\n  currency: eur\n  locale: ''\n");
    expect(readDisplayConfig()).toEqual({ currency: 'eur', locale: null });
  });

  it('caches the old value until invalidateDisplayConfig() is called', () => {
    writeFileSync(configPath(), 'display:\n  currency: eur\n  locale: de-DE\n');
    expect(readDisplayConfig()).toEqual({ currency: 'eur', locale: 'de-DE' });

    writeFileSync(configPath(), 'display:\n  currency: jpy\n  locale: ja-JP\n');
    expect(readDisplayConfig()).toEqual({ currency: 'eur', locale: 'de-DE' });

    invalidateDisplayConfig();
    expect(readDisplayConfig()).toEqual({ currency: 'jpy', locale: 'ja-JP' });
  });
});
