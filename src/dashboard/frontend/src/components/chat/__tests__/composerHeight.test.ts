/**
 * PAN-6670 WI-1: the composer height limits and the localStorage-backed store.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clampComposerHeight, commitComposerHeight, COMPOSER_HEIGHT_KEY, composerMaxHeight,
  getComposerHeight, previewComposerHeight, subscribeComposerHeight,
} from '../composerHeight';

beforeEach(() => {
  localStorage.clear();
  commitComposerHeight(null);
});

describe('clampComposerHeight', () => {
  it('treats non-finite or non-positive values as auto-size', () => {
    expect(clampComposerHeight(NaN, 400)).toBeNull();
    expect(clampComposerHeight(0, 400)).toBeNull();
    expect(clampComposerHeight(-5, 400)).toBeNull();
  });

  it('floors below the minimum', () => {
    expect(clampComposerHeight(20, 400)).toBe(60);
  });

  it('rounds and passes through an in-range value', () => {
    expect(clampComposerHeight(150.4, 400)).toBe(150);
  });

  it('ceilings at the max', () => {
    expect(clampComposerHeight(900, 400)).toBe(400);
  });
});

describe('composerMaxHeight', () => {
  it('returns Infinity when the view height is not yet known', () => {
    expect(composerMaxHeight(0, 100)).toBe(Number.POSITIVE_INFINITY);
  });

  it('leaves the transcript at least 30% of the view', () => {
    expect(composerMaxHeight(1000, 150)).toBe(550);
  });

  it('floors at the minimum when the view is small', () => {
    expect(composerMaxHeight(100, 150)).toBe(60);
  });
});

describe('composer height store', () => {
  it('previews without writing storage, and notifies listeners', () => {
    expect(getComposerHeight()).toBeNull();

    const listener = vi.fn();
    const unsubscribe = subscribeComposerHeight(listener);

    previewComposerHeight(240);

    expect(getComposerHeight()).toBe(240);
    expect(localStorage.getItem(COMPOSER_HEIGHT_KEY)).toBeNull();
    expect(listener).toHaveBeenCalled();

    unsubscribe();
  });

  it('commits a value to storage, and commits null to remove it', () => {
    commitComposerHeight(240);
    expect(localStorage.getItem(COMPOSER_HEIGHT_KEY)).toBe('240');
    expect(getComposerHeight()).toBe(240);

    commitComposerHeight(null);
    expect(localStorage.getItem(COMPOSER_HEIGHT_KEY)).toBeNull();
    expect(getComposerHeight()).toBeNull();
  });

  it('reads an invalid stored value as auto-size, and a valid one clamped to the minimum', () => {
    localStorage.setItem(COMPOSER_HEIGHT_KEY, 'abc');
    expect(getComposerHeight()).toBeNull();

    localStorage.setItem(COMPOSER_HEIGHT_KEY, '30');
    expect(getComposerHeight()).toBe(60);
  });
});
