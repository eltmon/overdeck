/** PAN-7895: each channel or space is offered once, and its notice survives a restart until it ends. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IntegrationInstallView } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { type ChatPlaceRef, endPlace, offerPlace } from '../../../../lib/overdeck/chat-place-records.js';
import { closeOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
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
function knowInstalls(list: Array<Pick<IntegrationInstallView, 'provider' | 'workspaceId'>> | null): void {
  setIntegrationInstalls({ peek: () => list } as unknown as IntegrationInstalls);
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-7895-places-'));
  process.env.OVERDECK_HOME = home;
  closeOverdeckDatabase();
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
