import { describe, expect, it } from 'vitest';

import {
  describeEmptyConversationSearch,
  isConversationIndexState,
  toConversationIndexState,
  type ConversationIndexState,
} from '../index-state.js';

const fullState: ConversationIndexState = {
  enabled: true,
  available: true,
  unavailableReason: null,
  chunkCount: 606337,
  indexedFileCount: 14568,
  lastIndexedAt: '2026-12-18T00:00:00.000Z',
  recentFailure: null,
};

describe('describeEmptyConversationSearch', () => {
  it('rule 1: null state', () => {
    expect(describeEmptyConversationSearch('flywheel', null)).toBe('No conversations matched "flywheel".');
  });

  it('rule 1: undefined state', () => {
    expect(describeEmptyConversationSearch('flywheel', undefined)).toBe('No conversations matched "flywheel".');
  });

  it('rule 2: disabled', () => {
    const state: ConversationIndexState = { ...fullState, enabled: false };
    expect(describeEmptyConversationSearch('flywheel', state)).toBe(
      'No conversations matched "flywheel". Transcript search is off (conversationSearch.enabled is false in ~/.overdeck/config.yaml), so only conversation titles were searched.',
    );
  });

  it('rule 3: unavailable with a reason', () => {
    const state: ConversationIndexState = { ...fullState, available: false, unavailableReason: 'no OpenAI key configured' };
    expect(describeEmptyConversationSearch('flywheel', state)).toBe(
      'No conversations matched "flywheel". Transcript search is unavailable (no OpenAI key configured), so only conversation titles were searched.',
    );
  });

  it('rule 3: unavailable with no reason falls back to "reason unknown"', () => {
    const state: ConversationIndexState = { ...fullState, available: false, unavailableReason: null };
    expect(describeEmptyConversationSearch('flywheel', state)).toBe(
      'No conversations matched "flywheel". Transcript search is unavailable (reason unknown), so only conversation titles were searched.',
    );
  });

  it('rule 4: empty index', () => {
    const state: ConversationIndexState = { ...fullState, chunkCount: 0 };
    expect(describeEmptyConversationSearch('flywheel', state)).toBe(
      'No conversations matched "flywheel". The transcript index is empty; it fills in the background while the dashboard runs, so only conversation titles were searched.',
    );
  });

  it('rule 5: recent embedding failure', () => {
    const state: ConversationIndexState = { ...fullState, recentFailure: 'You have no credits remaining.' };
    expect(describeEmptyConversationSearch('flywheel', state)).toBe(
      'No conversations matched "flywheel" in 606,337 indexed transcript chunks. The last embedding call failed (You have no credits remaining.), so meaning-based matches may be missing.',
    );
  });

  it('rule 6 (ac2): healthy index with formatted counts', () => {
    expect(describeEmptyConversationSearch('flywheel', fullState)).toBe(
      'No conversations matched "flywheel" in 606,337 indexed transcript chunks from 14,568 transcripts.',
    );
  });

  it('first-match-wins: disabled takes priority over an empty index', () => {
    const state: ConversationIndexState = { ...fullState, enabled: false, chunkCount: 0 };
    expect(describeEmptyConversationSearch('flywheel', state)).toContain('Transcript search is off');
  });

  it('first-match-wins: unavailable takes priority over a recent failure', () => {
    const state: ConversationIndexState = {
      ...fullState,
      available: false,
      unavailableReason: 'provider disabled',
      recentFailure: 'quota exceeded',
    };
    expect(describeEmptyConversationSearch('flywheel', state)).toContain('Transcript search is unavailable');
  });

  it('trims the query before quoting it', () => {
    expect(describeEmptyConversationSearch('  flywheel  ', null)).toBe('No conversations matched "flywheel".');
  });
});

describe('toConversationIndexState', () => {
  it('ac3: recentFailure is the last error reason when the failure is newer than the last success', () => {
    const state = toConversationIndexState({
      enabled: true,
      health: {
        lastErrorAt: '2026-12-18T12:00:00.000Z',
        lastErrorReason: 'You have no credits remaining.',
        lastSuccessAt: '2026-12-18T00:00:00.000Z',
      },
    });
    expect(state.recentFailure).toBe('You have no credits remaining.');
  });

  it('ac3: recentFailure is null when the last success is newer than the last failure', () => {
    const state = toConversationIndexState({
      enabled: true,
      health: {
        lastErrorAt: '2026-12-18T00:00:00.000Z',
        lastErrorReason: 'You have no credits remaining.',
        lastSuccessAt: '2026-12-18T12:00:00.000Z',
      },
    });
    expect(state.recentFailure).toBeNull();
  });

  it('recentFailure is the last error reason when there has never been a success', () => {
    const state = toConversationIndexState({
      enabled: true,
      health: {
        lastErrorAt: '2026-12-18T00:00:00.000Z',
        lastErrorReason: 'You have no credits remaining.',
        lastSuccessAt: null,
      },
    });
    expect(state.recentFailure).toBe('You have no credits remaining.');
  });

  it('recentFailure is null when there has never been a failure', () => {
    const state = toConversationIndexState({ enabled: true, health: null });
    expect(state.recentFailure).toBeNull();
  });

  it('defaults available to false, numbers to 0, and strings to null when absent', () => {
    const state = toConversationIndexState({ enabled: true });
    expect(state).toEqual({
      enabled: true,
      available: false,
      unavailableReason: null,
      chunkCount: 0,
      indexedFileCount: 0,
      lastIndexedAt: null,
      recentFailure: null,
    });
  });

  it('carries through explicit values', () => {
    const state = toConversationIndexState({
      enabled: true,
      available: true,
      unavailableReason: null,
      chunkCount: 606337,
      indexedFileCount: 14568,
      lastIndexedAt: '2026-12-18T00:00:00.000Z',
      health: null,
    });
    expect(state.chunkCount).toBe(606337);
    expect(state.indexedFileCount).toBe(14568);
    expect(state.lastIndexedAt).toBe('2026-12-18T00:00:00.000Z');
  });
});

describe('isConversationIndexState', () => {
  it('ac4: returns false for null', () => {
    expect(isConversationIndexState(null)).toBe(false);
  });

  it('ac4: returns false for a string', () => {
    expect(isConversationIndexState('not a state')).toBe(false);
  });

  it('ac4: returns false for an object missing chunkCount', () => {
    const { chunkCount: _chunkCount, ...rest } = fullState;
    expect(isConversationIndexState(rest)).toBe(false);
  });

  it('ac4: returns true for a full state', () => {
    expect(isConversationIndexState(fullState)).toBe(true);
  });
});
