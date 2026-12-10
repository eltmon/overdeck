import { describe, expect, it } from 'vitest';
import type { McpSignIn } from '../../Settings/anywhere/anywhereApi';
import type { BotConnection } from '../botAttribution';
import {
  DEFAULT_EXPIRY_HOURS,
  EXPIRY_CHOICES,
  STATUS_BADGE,
  botDisplayName,
  parseFilePaths,
  safeLinkHref,
  taskTargetFamilies,
} from '../botTaskModel';

function signIn(familyId: string, clientId: string, createdAt: string, lastUsedAt: string | null): BotConnection {
  const row: McpSignIn = {
    familyId,
    clientId,
    clientName: 'ChatGPT',
    level: 'message',
    scopes: ['read:state'],
    createdAt,
    lastUsedAt,
    accessExpiresAt: null,
    refreshExpiresAt: '2027-01-01T00:00:00Z',
    headless: false,
    sharedAddress: false,
  };
  return { kind: 'sign-in', row };
}

const connector: BotConnection = {
  kind: 'connector',
  row: { id: 'conn-1', name: 'Hermes', scopes: ['read:state'], createdAt: '2026-12-09T00:00:00Z', lastUsedAt: '2026-12-09T12:00:00Z' },
};

describe('taskTargetFamilies', () => {
  it('picks only the family of one client with the later lastUsedAt ?? createdAt', () => {
    const targets = taskTargetFamilies([
      signIn('fam-1', 'client-1', '2026-12-01T00:00:00Z', '2026-12-05T00:00:00Z'),
      signIn('fam-2', 'client-1', '2026-12-02T00:00:00Z', '2026-12-08T00:00:00Z'),
    ]);
    expect([...targets]).toEqual(['fam-2']);
  });

  it('compares a family with lastUsedAt null by createdAt', () => {
    const targets = taskTargetFamilies([
      signIn('fam-1', 'client-1', '2026-12-01T00:00:00Z', '2026-12-03T00:00:00Z'),
      signIn('fam-2', 'client-1', '2026-12-04T00:00:00Z', null),
    ]);
    expect([...targets]).toEqual(['fam-2']);
  });

  it('never includes a connector', () => {
    expect(taskTargetFamilies([connector]).size).toBe(0);
    const targets = taskTargetFamilies([connector, signIn('fam-1', 'client-1', '2026-12-01T00:00:00Z', null)]);
    expect([...targets]).toEqual(['fam-1']);
  });

  it('gives two clients two targets', () => {
    const targets = taskTargetFamilies([
      signIn('fam-1', 'client-1', '2026-12-01T00:00:00Z', null),
      signIn('fam-2', 'client-2', '2026-12-01T00:00:00Z', null),
    ]);
    expect([...targets].sort()).toEqual(['fam-1', 'fam-2']);
  });
});

describe('parseFilePaths', () => {
  it('accepts an empty field', () => {
    expect(parseFilePaths('')).toEqual({ ok: true, paths: [] });
  });

  it('trims lines and ignores blank ones', () => {
    expect(parseFilePaths('/a\n\n  /b  \n')).toEqual({ ok: true, paths: ['/a', '/b'] });
  });

  it('refuses the first line that is not a full path, by its line number', () => {
    expect(parseFilePaths('/a\nvideo.mp4')).toEqual({ ok: false, error: 'Line 2 is not a full path. Start it with /.' });
  });

  it('accepts a Windows drive path', () => {
    expect(parseFilePaths('C:\\x\\y.mp4')).toEqual({ ok: true, paths: ['C:\\x\\y.mp4'] });
  });
});

describe('botDisplayName', () => {
  it('names a known client by its product', () => {
    expect(botDisplayName('Cursor')).toBe('Grok Bot');
  });

  it('trims an unknown name', () => {
    expect(botDisplayName(' My app ')).toBe('My app');
  });
});

describe('safeLinkHref', () => {
  it('keeps an https link', () => {
    expect(safeLinkHref('https://youtu.be/x')).toBe('https://youtu.be/x');
  });

  it('refuses a javascript: link and text that is not a URL', () => {
    expect(safeLinkHref('javascript:alert(1)')).toBeNull();
    expect(safeLinkHref('not a url')).toBeNull();
  });
});

describe('STATUS_BADGE and expiry choices', () => {
  it('keeps a live task neutral and a done task done', () => {
    expect(STATUS_BADGE.claimed.tone).toBe('neutral');
    expect(STATUS_BADGE.queued.tone).toBe('neutral');
    expect(STATUS_BADGE.done.tone).toBe('done');
    expect(STATUS_BADGE.failed.tone).toBe('bad');
  });

  it('offers 1 hour to 7 days with 7 days as the default', () => {
    expect(EXPIRY_CHOICES.map((choice) => choice.hours)).toEqual([1, 6, 24, 72, 168]);
    expect(DEFAULT_EXPIRY_HOURS).toBe(168);
  });
});
