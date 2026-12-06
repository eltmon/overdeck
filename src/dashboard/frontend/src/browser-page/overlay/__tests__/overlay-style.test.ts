import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createDesignOverlay, type DesignOverlay } from '../index';
import { STYLE_PROPERTIES } from '../style-tweaks';
import { addButton, press, resetLayout, THEME } from './overlay-fixtures';

// PAN-6040 (WI-7): live style tweaks on the selected elements.

describe('Design Mode style tweaks (PAN-6040 WI-7)', () => {
  let overlay: DesignOverlay;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] });
    resetLayout();
    overlay = createDesignOverlay();
  });

  afterEach(() => {
    overlay.stop();
    document.body.innerHTML = '';
    vi.useRealTimers();
  });

  const selectBoth = () => {
    const a = addButton('a', 0, 0);
    const b = addButton('b', 100, 0);
    a.setAttribute('style', 'margin: 0px');
    overlay.start({ tool: 'select', theme: THEME, allowUntrustedEvents: true });
    press(a);
    press(b, { shiftKey: true });
    return { a, b };
  };

  it('applies a margin to every selected element and records the first element’s computed value', () => {
    const { a, b } = selectBoth();
    overlay.setStyle('margin', '12px');
    expect(a.style.getPropertyValue('margin')).toBe('12px');
    expect(a.style.getPropertyPriority('margin')).toBe('important');
    expect(b.style.getPropertyValue('margin')).toBe('12px');
    overlay.setStyle('margin', '16px');
    expect(overlay.drain().state!.styleChanges).toEqual([{ property: 'margin', previousValue: '0px', value: '16px' }]);
  });

  it('a border width also sets a solid border style', () => {
    const { a } = selectBoth();
    overlay.setStyle('border-width', '2px');
    expect(a.style.getPropertyValue('border-width')).toBe('2px');
    expect(a.style.getPropertyValue('border-style')).toBe('solid');
    overlay.setStyle('border-width', null);
    expect(a.style.getPropertyValue('border-width')).toBe('');
    expect(a.style.getPropertyValue('border-style')).toBe('');
    expect(overlay.drain().state!.styleChanges).toEqual([]);
  });

  it('null restores one property and keeps the others', () => {
    const { a } = selectBoth();
    overlay.setStyle('margin', '12px');
    overlay.setStyle('opacity', '0.5');
    overlay.setStyle('margin', null);
    expect(a.style.getPropertyValue('margin')).toBe('0px');
    expect(a.style.getPropertyValue('opacity')).toBe('0.5');
    expect(overlay.drain().state!.styleChanges.map((change) => change.property)).toEqual(['opacity']);
  });

  it('reset restores an element that had its own inline color', () => {
    const own = addButton('own', 0, 0);
    own.setAttribute('style', 'color: red');
    overlay.start({ tool: 'select', theme: THEME, allowUntrustedEvents: true });
    press(own);
    overlay.setStyle('color', 'blue');
    expect(own.style.getPropertyValue('color')).toBe('blue');
    overlay.resetStyles();
    expect(own.getAttribute('style')).toBe('color: red');
    expect(overlay.drain().state!.styleChanges).toEqual([]);
  });

  it('stop() restores everything, including elements that had no style attribute', () => {
    const { a, b } = selectBoth();
    overlay.setStyle('padding', '8px');
    overlay.setStyle('gap', '4px');
    overlay.stop();
    expect(a.getAttribute('style')).toBe('margin: 0px');
    expect(b.hasAttribute('style')).toBe(false);
  });

  it('clearing or deselecting restores the element', () => {
    const { a, b } = selectBoth();
    overlay.setStyle('width', '200px');
    const ids = overlay.drain().state!.selection.map((target) => target.id);
    overlay.deselect(ids[1]!);
    expect(b.hasAttribute('style')).toBe(false);
    expect(a.style.getPropertyValue('width')).toBe('200px');
    overlay.clear();
    expect(a.getAttribute('style')).toBe('margin: 0px');
    expect(overlay.drain().state!.styleChanges).toEqual([]);
  });

  it('seeds every Style panel property from the first selected element, cut to 200 characters', () => {
    const a = addButton('a', 0, 0);
    a.setAttribute('style', `font-family: ${'x'.repeat(300)}; gap: normal; margin: 3px`);
    overlay.start({ tool: 'select', theme: THEME, allowUntrustedEvents: true });
    expect(overlay.drain().state!.styleSeed).toBeNull();
    press(a);
    const seed = overlay.drain().state!.styleSeed!;
    expect(Object.keys(seed).sort()).toEqual([...STYLE_PROPERTIES].sort());
    expect(seed.margin).toBe('3px');
    expect(seed['font-family']!.length).toBeLessThanOrEqual(200);
  });
});
