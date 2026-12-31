/** PAN-8027: what a page load of `/issues/<ID>` opens on a phone, and what stands behind a drawer. */
import { describe, expect, it } from 'vitest';

import { getLastTab, LAST_TAB_STORAGE_KEY, phoneIssueAddress } from './routes';

describe('getLastTab', () => {
  it('gives All workspaces for a stored workspace, whose tab is empty without its id (PAN-8029)', () => {
    window.localStorage.setItem(LAST_TAB_STORAGE_KEY, 'workspace');
    expect(getLastTab()).toBe('workspaces');
    window.localStorage.removeItem(LAST_TAB_STORAGE_KEY);
    expect(getLastTab()).toBeNull();
  });
});

describe('phoneIssueAddress', () => {
  const PHONE = { coarsePointer: true, screenWidth: 390, screenHeight: 844 };

  it.each([
    ['a phone', PHONE],
    ['a phone on its side', { ...PHONE, screenWidth: 844, screenHeight: 390 }],
  ])('sends %s to the phone screen', (_name, device) => {
    expect(phoneIssueAddress({ pathname: '/issues/PAN-7' }, device)).toBe('/m/pipeline?issue=PAN-7');
  });

  it.each([
    ['a tablet', { coarsePointer: true, screenWidth: 820, screenHeight: 1180 }],
    ['a desktop', { coarsePointer: false, screenWidth: 1920, screenHeight: 1080 }],
    ['a small desktop screen', { coarsePointer: false, screenWidth: 800, screenHeight: 480 }],
  ])('leaves %s on the full page', (_name, device) => {
    expect(phoneIssueAddress({ pathname: '/issues/PAN-7' }, device)).toBeNull();
  });

  it('leaves every other path alone', () => {
    for (const pathname of ['/', '/m/pipeline', '/team', '/command-deck/overdeck/PAN-7']) {
      expect(phoneIssueAddress({ pathname }, PHONE)).toBeNull();
    }
  });
});
