/** PAN-8027: what a page load of `/issues/<ID>` opens. */
import { describe, expect, it } from 'vitest';

import { issueRouteSurface, phoneIssueAddress } from './routes';

describe('issueRouteSurface', () => {
  it('is the full page in Advanced mode', () => {
    expect(issueRouteSurface('advanced', '')).toBe('full-page');
    expect(issueRouteSurface('advanced', '?agent=a1')).toBe('full-page');
  });

  // PAN-6014: a link to one agent's session; the simple page has no terminal.
  it('is the simple page in Simple mode, except for the session of an agent', () => {
    expect(issueRouteSurface('simple', '')).toBe('simple-page');
    expect(issueRouteSurface('simple', '?tab=files')).toBe('simple-page');
    expect(issueRouteSurface('simple', '?tab=terminal&agent=planning-pan-6010')).toBe('full-page');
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
