/** PAN-7895: each channel or space is offered once, and its notice survives a restart until it ends. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IntegrationInstallView } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type ChatPlaceRef, endPlace, offerPlace } from '../../../../lib/overdeck/chat-place-records.js';
import { closeOverdeckDatabase } from '../../../../lib/overdeck/infra.js';

const check = vi.hoisted(() => ({ everybodyAllowed: vi.fn<(ref: ChatPlaceRef) => Promise<boolean>>() }));
vi.mock('../chat-place-people.js', () => check);

import { chatPlaceNotices } from '../chat-places.js';
import { type IntegrationInstalls, setIntegrationInstalls } from '../integration-installs.js';

const T0 = Date.parse('2026-12-29T12:00:00.000Z');
const TEAM: ChatPlaceRef = { provider: 'google-chat', installationId: '1001', place: 'AAAA' };
const CHANNEL: ChatPlaceRef = { provider: 'slack', installationId: 'T1', place: 'C0WEB' };
const TEAM_ROW = { provider: 'google-chat', workspaceId: '1001', place: 'AAAA', label: 'Team', offeredAt: '2026-12-29T12:00:00.000Z' };
const oldHome = process.env.OVERDECK_HOME;
let home: string;

const offer = (ref: ChatPlaceRef, extra: { label?: string | null; done?: boolean; now?: number } = {}) => offerPlace({ ...ref, label: 'Team', done: false, now: T0, ...extra });
const places = () => chatPlaceNotices().map((row) => row.place);
function knowInstalls(list: Array<Pick<IntegrationInstallView, 'provider' | 'workspaceId'> & { allowed?: string[] }> | null): void {
  const installs = list?.map(({ allowed = [], ...install }) => ({ ...install, installer: { id: 'ADA', name: 'Ada' }, allowlist: allowed.map((id) => ({ id, name: id })) })) ?? null;
  setIntegrationInstalls({ peek: () => installs } as unknown as IntegrationInstalls);
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-7895-places-'));
  process.env.OVERDECK_HOME = home;
  closeOverdeckDatabase();
  check.everybodyAllowed.mockReset().mockResolvedValue(false);
});
afterEach(() => {
  setIntegrationInstalls(null);
  closeOverdeckDatabase();
  if (oldHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = oldHome;
  rmSync(home, { recursive: true, force: true });
});

describe('chat places (PAN-7895)', () => {
  it('makes one notice of two offers, and keeps the first one', () => {
    expect(offer(TEAM)).toBe(true);
    expect(offer(TEAM, { label: 'Renamed', now: T0 + 1 })).toBe(false);
    expect(chatPlaceNotices()).toEqual([TEAM_ROW]);
  });

  it('tells the places of two connections apart, oldest first', () => {
    offer(CHANNEL, { label: null, now: T0 + 5 });
    offer({ ...TEAM, installationId: '2002' }, { now: T0 + 1 });
    offer(TEAM);
    expect(chatPlaceNotices().map((row) => [row.workspaceId, row.label])).toEqual([['1001', 'Team'], ['2002', 'Team'], ['T1', null]]);
  });

  it('shows no notice of a place that is done, from the start or later, and never offers it again', () => {
    expect(offer(TEAM, { done: true })).toBe(true);
    expect(offer(CHANNEL)).toBe(true);
    expect(places()).toEqual(['C0WEB']);
    expect(endPlace(CHANNEL, T0 + 1)).toBe(true);
    expect(endPlace(CHANNEL, T0 + 2)).toBe(false);
    expect(offer(TEAM)).toBe(false);
    expect(offer(CHANNEL)).toBe(false);
    expect(places()).toEqual([]);
  });

  it('survives a restart, open and done', () => {
    offer(TEAM);
    offer(CHANNEL);
    endPlace(CHANNEL, T0 + 1);
    closeOverdeckDatabase();
    expect(chatPlaceNotices()).toEqual([TEAM_ROW]);
    expect(offer(CHANNEL)).toBe(false);
  });

  it('leaves out a place whose connection is gone, and none while the connections are not known', () => {
    offer(TEAM);
    offer(CHANNEL);
    knowInstalls(null);
    expect(places()).toEqual(['AAAA', 'C0WEB']);
    // The same id at another service is another connection.
    knowInstalls([{ provider: 'google-chat', workspaceId: '1001' }, { provider: 'linear', workspaceId: 'T1' }]);
    expect(places()).toEqual(['AAAA']);
    knowInstalls([]);
    expect(places()).toEqual([]);
  });
});

describe('a notice of a place where everybody is allowed (PAN-8220)', () => {
  /** What was checked before is kept for the life of the server, so each test has a connection of its own. */
  let install: { provider: 'google-chat'; workspaceId: string };
  let team: ChatPlaceRef;
  let count = 0;
  const flush = () => new Promise((resolve) => { setImmediate(resolve); });
  beforeEach(() => {
    install = { provider: 'google-chat', workspaceId: `90${count += 1}` };
    team = { ...TEAM, installationId: install.workspaceId };
    offer(team);
  });

  it('is left out of the next read, and stays out after a restart', async () => {
    check.everybodyAllowed.mockResolvedValue(true);
    knowInstalls([{ ...install, allowed: ['BO'] }]);
    expect(places()).toEqual(['AAAA']); // This read does not wait for the check.
    await flush();
    expect(places()).toEqual([]);
    closeOverdeckDatabase();
    expect(places()).toEqual([]);
    expect(offer(team)).toBe(false);
    expect(check.everybodyAllowed.mock.calls).toEqual([[team]]);
  });

  it('that was open at a restart is checked again by the new server', async () => {
    knowInstalls([install]);
    places();
    await flush();
    vi.resetModules();
    const fresh = await import('../chat-places.js');
    const records = await import('../../../../lib/overdeck/chat-place-records.js');
    (await import('../integration-installs.js')).setIntegrationInstalls({ peek: () => [{ ...install, installer: { id: 'ADA' }, allowlist: [] }] } as unknown as IntegrationInstalls);
    check.everybodyAllowed.mockResolvedValue(true);
    expect(fresh.chatPlaceNotices()).toHaveLength(1);
    await flush();
    expect(fresh.chatPlaceNotices()).toEqual([]);
    expect(records.openPlaces()).toEqual([]);
    (await import('../../../../lib/overdeck/infra.js')).closeOverdeckDatabase();
  });

  it('is checked once over many reads, also after a failure, and once more when the allowed people change', async () => {
    knowInstalls([{ ...install, allowed: ['BO', 'CY'] }]);
    for (let read = 0; read < 5; read += 1) {
      expect(places()).toEqual(['AAAA']);
      await flush();
    }
    knowInstalls([{ ...install, allowed: ['CY', 'BO'] }]); // The same people in another order.
    places();
    expect(check.everybodyAllowed).toHaveBeenCalledTimes(1);

    check.everybodyAllowed.mockResolvedValue(true);
    knowInstalls([{ ...install, allowed: ['BO', 'CY', 'DEE'] }]);
    expect(places()).toEqual(['AAAA']);
    await flush();
    expect(places()).toEqual([]);
    expect(check.everybodyAllowed).toHaveBeenCalledTimes(2);
  });

  it('is not checked while the connections are not known', () => {
    knowInstalls(null);
    expect(places()).toEqual(['AAAA']);
    expect(check.everybodyAllowed).not.toHaveBeenCalled();
  });

  it('stays while a check has no answer, and no read waits for it', () => {
    check.everybodyAllowed.mockReturnValue(new Promise(() => undefined));
    knowInstalls([install]);
    expect([places(), places()]).toEqual([['AAAA'], ['AAAA']]);
    expect(check.everybodyAllowed).toHaveBeenCalledTimes(1);
  });
});
