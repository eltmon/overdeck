import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  MANAGED_POLICY_CACHE_MS,
  clearManagedPolicyCache,
  isInvalidManagedPolicy,
  managedPolicyPath,
  parseManagedPolicy,
  readManagedPolicy,
} from '../managed-policy.js';

// PAN-6042 D-12: the machine-wide managed policy file — path per OS, strict schema, 30 s cache.

const LINUX_PATH = '/etc/overdeck/policy.json';

function enoent(): NodeJS.ErrnoException {
  return Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
}

const policyText = (settings: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ schemaVersion: 1, organization: 'Acme IT', supportUrl: 'https://it.acme.example/browser', settings, ...extra });

beforeEach(() => {
  clearManagedPolicyCache();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('managedPolicyPath', () => {
  it('names the file for each OS', () => {
    expect(managedPolicyPath('linux', {})).toBe(LINUX_PATH);
    expect(managedPolicyPath('darwin', {})).toBe('/Library/Application Support/Overdeck/policy.json');
    expect(managedPolicyPath('win32', { ProgramData: 'D:\\ProgramData' })).toBe('D:\\ProgramData\\Overdeck\\policy.json');
    expect(managedPolicyPath('win32', {})).toBe('C:\\ProgramData\\Overdeck\\policy.json');
  });
});

describe('readManagedPolicy', () => {
  it('returns null when no policy file exists', async () => {
    const readFile = vi.fn(async () => {
      throw enoent();
    });
    await expect(readManagedPolicy({ platform: 'linux', readFile })).resolves.toBeNull();
    expect(readFile).toHaveBeenCalledWith(LINUX_PATH);
  });

  it('returns the organization, support link and a locked browser.agentAccess value', async () => {
    const readFile = vi.fn(async () => policyText({ 'browser.agentAccess': { value: false, locked: true } }));
    const result = await readManagedPolicy({ platform: 'linux', readFile });
    expect(result).toEqual({
      path: LINUX_PATH,
      organization: 'Acme IT',
      supportUrl: 'https://it.acme.example/browser',
      settings: { 'browser.agentAccess': { value: false, locked: true } },
    });
  });

  it('keeps unlocked values and every known key', async () => {
    const settings = {
      'browser.agentAccess': { value: true, locked: false },
      'browser.cookieImport': { value: false, locked: false },
      'browser.previewTunnel': { value: true, locked: true },
    };
    const result = await readManagedPolicy({ platform: 'linux', readFile: async () => policyText(settings, { supportUrl: undefined }) });
    expect(result).toMatchObject({ supportUrl: null, settings });
  });

  it('is invalid and names the key when a settings key is unknown', async () => {
    const result = await readManagedPolicy({
      platform: 'linux',
      readFile: async () => policyText({ 'browser.telemetry': { value: false, locked: true } }),
    });
    expect(isInvalidManagedPolicy(result)).toBe(true);
    expect(result).toEqual({ path: LINUX_PATH, invalid: 'unknown key "settings.browser.telemetry"' });
  });

  it('is invalid when the file cannot be read', async () => {
    const readFile = async () => {
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    };
    const result = await readManagedPolicy({ platform: 'linux', readFile });
    expect(result).toEqual({ path: LINUX_PATH, invalid: 'cannot read the file (EACCES)' });
  });

  it('serves the cached value for 30 s, then reads the changed file', async () => {
    vi.useFakeTimers();
    let text = policyText({ 'browser.agentAccess': { value: false, locked: true } });
    const readFile = vi.fn(async () => text);

    const first = await readManagedPolicy({ platform: 'linux', readFile });
    text = policyText({ 'browser.agentAccess': { value: true, locked: true } });
    vi.advanceTimersByTime(MANAGED_POLICY_CACHE_MS - 1);
    await expect(readManagedPolicy({ platform: 'linux', readFile })).resolves.toEqual(first);
    expect(readFile).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    const next = await readManagedPolicy({ platform: 'linux', readFile });
    expect(readFile).toHaveBeenCalledTimes(2);
    expect(next).toMatchObject({ settings: { 'browser.agentAccess': { value: true, locked: true } } });
  });

  it('shares one read between concurrent callers', async () => {
    const readFile = vi.fn(async () => policyText({}));
    await Promise.all([1, 2, 3].map(() => readManagedPolicy({ platform: 'linux', readFile })));
    expect(readFile).toHaveBeenCalledTimes(1);
  });
});

describe('parseManagedPolicy', () => {
  const parse = (value: unknown) => parseManagedPolicy(typeof value === 'string' ? value : JSON.stringify(value), LINUX_PATH);

  it.each([
    ['not JSON', '{', /not valid JSON/],
    ['an array', [], /top level must be a JSON object/],
    ['an unknown top-level key', { schemaVersion: 1, organization: 'A', settings: {}, telemetry: false }, /unknown key "telemetry"/],
    ['schemaVersion 2', { schemaVersion: 2, organization: 'A', settings: {} }, /schemaVersion must be 1/],
    ['a blank organization', { schemaVersion: 1, organization: ' ', settings: {} }, /organization/],
    ['a non-http support URL', { schemaVersion: 1, organization: 'A', supportUrl: 'javascript:alert(1)', settings: {} }, /supportUrl/],
    ['missing settings', { schemaVersion: 1, organization: 'A' }, /settings must be an object/],
    [
      'an unknown setting field',
      { schemaVersion: 1, organization: 'A', settings: { 'browser.agentAccess': { value: true, locked: true, why: 'x' } } },
      /unknown key "settings.browser.agentAccess.why"/,
    ],
    [
      'a non-boolean value',
      { schemaVersion: 1, organization: 'A', settings: { 'browser.agentAccess': { value: 'no', locked: true } } },
      /value must be true or false/,
    ],
    [
      'a missing locked flag',
      { schemaVersion: 1, organization: 'A', settings: { 'browser.agentAccess': { value: true } } },
      /locked must be true or false/,
    ],
  ])('rejects %s', (_name, input, reason) => {
    const result = parse(input);
    expect('invalid' in result && result.invalid).toMatch(reason);
  });
});
