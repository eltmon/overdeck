/** PAN-8027: the drawer has one history entry of its own, and the state of the page behind it survives. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readDeckHistoryEntry } from '../deckHistory';
import { writeDrawerAddress } from '../drawerHistory';

const address = () => window.location.pathname + window.location.search;
let push: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  window.history.replaceState({ other: 'kept' }, '', '/usage?metric=cost');
  push = vi.spyOn(window.history, 'pushState');
});
afterEach(() => { vi.restoreAllMocks(); });

describe('writeDrawerAddress', () => {
  it('adds one entry for an open, and none for a change or a close', () => {
    writeDrawerAddress('/usage?metric=cost&issue=PAN-1', 'open');
    writeDrawerAddress('/usage?metric=cost&issue=PAN-2&tab=plan', 'change');
    expect(address()).toBe('/usage?metric=cost&issue=PAN-2&tab=plan');
    writeDrawerAddress('/usage?metric=cost', 'close');
    expect(address()).toBe('/usage?metric=cost');
    expect(push).toHaveBeenCalledTimes(1);
    expect(window.history.state.other).toBe('kept');
  });

  it('takes the closed entry for the next open, until the address changes', () => {
    writeDrawerAddress('/usage?metric=cost&issue=PAN-1', 'open');
    writeDrawerAddress('/usage?metric=cost', 'close');
    writeDrawerAddress('/usage?metric=cost&issue=PAN-2', 'open');
    writeDrawerAddress('/usage?metric=cost', 'close');
    expect(push).toHaveBeenCalledTimes(1);

    window.history.replaceState(window.history.state, '', '/usage?metric=tokens');
    writeDrawerAddress('/usage?metric=tokens&issue=PAN-3', 'open');
    expect(push).toHaveBeenCalledTimes(2);
  });

  it('returns to the address of the page, also when the drawer used a parameter of the same name', () => {
    window.history.replaceState(null, '', '/command-deck/alpha/PAN-5?tab=plan');
    writeDrawerAddress('/command-deck/alpha/PAN-5?tab=terminal&issue=PAN-1', 'open');
    writeDrawerAddress('/command-deck/alpha/PAN-5', 'close');
    expect(address()).toBe('/command-deck/alpha/PAN-5?tab=plan');
  });

  it('closes a drawer that a page load opened at the given address, and adds an entry for the next open', () => {
    window.history.replaceState(null, '', '/usage?issue=PAN-1');
    writeDrawerAddress('/usage', 'close');
    expect(address()).toBe('/usage');
    writeDrawerAddress('/usage?issue=PAN-2', 'open');
    expect(push).toHaveBeenCalledTimes(1);
  });

  it('keeps the deck entry valid under the drawer and after it, and leaves the transcript place to the page', () => {
    const entry = { version: 1, deckKey: 'alpha', paneId: 'p1', viewMode: 'conversation', path: '/conv/A' };
    window.history.replaceState({ overdeckDeck: entry, transcriptReturn: { conversationName: 'A' } }, '', '/conv/A');
    writeDrawerAddress('/conv/A?issue=PAN-1', 'open');
    expect(readDeckHistoryEntry()).toEqual({ ...entry, path: '/conv/A?issue=PAN-1' });
    expect(window.history.state.transcriptReturn).toBeUndefined();
    writeDrawerAddress('/conv/A', 'close');
    expect(readDeckHistoryEntry()).toEqual(entry);
  });
});
