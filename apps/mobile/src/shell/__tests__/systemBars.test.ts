import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({ platform: 'android', setStyle: vi.fn(async () => undefined) }));
vi.mock('../platform', () => ({ shellPlatform: () => native.platform }));
vi.mock('@capacitor/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@capacitor/core')>()),
  SystemBars: { setStyle: native.setStyle },
}));

import { barSurface, parseColor, setBarStyle, surfaceOf, watchBars } from '../systemBars';

beforeEach(() => {
  vi.useFakeTimers();
  native.setStyle.mockClear();
});
afterEach(() => vi.useRealTimers());

describe('surfaceOf', () => {
  it.each([
    ['the navy header of Blueprint', ['rgb(16, 37, 53)'], 'dark'],
    ['a white page', ['rgba(0, 0, 0, 0)', 'rgb(255, 255, 255)'], 'light'],
    ['a mixed color', ['color(srgb 0.05 0.05 0.06)'], 'dark'],
    ['a scrim over a white page', ['rgba(12, 12, 18, 0.42)', 'rgb(255, 255, 255)'], 'light'],
    ['a thick scrim over a white page', ['rgba(0, 0, 0, 0.8)', 'rgb(255, 255, 255)'], 'dark'],
    ['the top paint, not the one it covers', ['rgb(255, 255, 255)', 'rgb(0, 0, 0)'], 'light'],
  ])('%s', (_name, paints, surface) => {
    expect(surfaceOf(paints)).toBe(surface);
  });

  it('says nothing when no paint is opaque', () => {
    expect(surfaceOf([])).toBeNull();
    expect(surfaceOf(['rgba(0, 0, 0, 0.4)'])).toBeNull();
    expect(parseColor('transparent')).toBeNull();
  });
});

describe('barSurface', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    Reflect.deleteProperty(document, 'elementsFromPoint');
  });

  it.each([['0px', null], ['', null], ['47px', 'dark']])('with an inset of "%s" the surface is %s: a bar that is not on the page has none', (padding, surface) => {
    const header = document.createElement('header');
    document.elementsFromPoint = () => [header];
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el) => (el === header ? { backgroundColor: 'rgb(12, 48, 43)' } : { paddingTop: padding, paddingBottom: padding }) as CSSStyleDeclaration);
    expect(barSurface('top')).toBe(surface);
    expect(barSurface('bottom')).toBe(surface);
  });
});

describe('setBarStyle', () => {
  it('styles both bars on Android, each by its own surface', () => {
    native.platform = 'android';
    setBarStyle('top', 'dark');
    setBarStyle('bottom', 'light');
    expect(native.setStyle.mock.calls).toEqual([[{ style: 'DARK', bar: 'StatusBar' }], [{ style: 'LIGHT', bar: 'NavigationBar' }]]);
  });

  it('never sends a navigation style to iOS, where it would change the status bar', () => {
    native.platform = 'ios';
    setBarStyle('top', 'dark');
    setBarStyle('bottom', 'light');
    expect(native.setStyle.mock.calls).toEqual([[{ style: 'DARK', bar: 'StatusBar' }]]);
  });
});

describe('watchBars', () => {
  it('measures at most once in 100 ms while the page changes, and at once after a turn or a return', async () => {
    const listener = vi.fn();
    const stop = watchBars(listener);
    for (let i = 0; i < 5; i++) {
      document.body.append(document.createElement('p'));
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(listener).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(listener.mock.calls).toEqual([[false]]);
    window.dispatchEvent(new Event('resize'));
    document.dispatchEvent(new Event('visibilitychange'));
    expect(listener.mock.calls).toEqual([[false], [true], [true]]);
    stop();
    document.body.replaceChildren();
    window.dispatchEvent(new Event('resize'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(listener).toHaveBeenCalledTimes(3);
  });
});
