import { describe, expect, it, vi } from 'vitest';
import type { KeyboardEvent } from 'react';

import { resizeHandleProps, type ResizeHandleOptions } from './resizeHandle';

function press(key: string, options: Partial<ResizeHandleOptions> = {}, modifiers: Partial<KeyboardEvent> = {}) {
  const onResize = vi.fn();
  const preventDefault = vi.fn();
  const props = resizeHandleProps({
    label: 'Resize lists', orientation: 'vertical', grow: 'ArrowRight', step: 16,
    value: 300, min: 200, max: 480, onResize, ...options,
  });
  props.onKeyDown({
    key, altKey: false, ctrlKey: false, metaKey: false, preventDefault,
    currentTarget: document.createElement('div'), ...modifiers,
  } as unknown as KeyboardEvent<HTMLElement>);
  return { onResize, preventDefault };
}

describe('resizeHandleProps (PAN-8431)', () => {
  it.each([
    ['ArrowRight', 'ArrowLeft'],
    ['ArrowLeft', 'ArrowRight'],
    ['ArrowUp', 'ArrowDown'],
    ['ArrowDown', 'ArrowUp'],
  ] as const)('%s makes it larger and %s makes it smaller', (grow, shrink) => {
    const larger = press(grow, { grow });
    expect(larger.onResize).toHaveBeenCalledExactlyOnceWith(316);
    expect(larger.preventDefault).toHaveBeenCalledOnce();
    expect(press(shrink, { grow }).onResize).toHaveBeenCalledExactlyOnceWith(284);
  });

  it('Home goes to the smallest size and End to the largest', () => {
    expect(press('Home').onResize).toHaveBeenCalledWith(200);
    expect(press('End').onResize).toHaveBeenCalledWith(480);
  });

  it('a step never passes an end, and is a whole number', () => {
    expect(press('ArrowRight', { value: 475 }).onResize).toHaveBeenCalledWith(480);
    expect(press('ArrowLeft', { value: 205 }).onResize).toHaveBeenCalledWith(200);
    expect(press('ArrowRight', { value: 300.4 }).onResize).toHaveBeenCalledWith(316);
  });

  it('a step starts from the size on screen, or from the value when nothing is measured', () => {
    expect(press('ArrowRight', { measure: () => 250 }).onResize).toHaveBeenCalledWith(266);
    expect(press('ArrowRight', { measure: () => 0 }).onResize).toHaveBeenCalledWith(316);
  });

  it.each([
    ['Tab', {}], ['Enter', {}], ['ArrowUp', {}], ['ArrowDown', {}],
    ['ArrowLeft', { altKey: true }], ['Home', { ctrlKey: true }], ['ArrowRight', { metaKey: true }],
  ])('leaves %s alone (%o)', (key, modifiers) => {
    const { onResize, preventDefault } = press(key, {}, modifiers);
    expect(onResize).not.toHaveBeenCalled();
    expect(preventDefault).not.toHaveBeenCalled();
  });

  it('says what it is and where it stands', () => {
    const props = resizeHandleProps({
      label: 'Resize panes', orientation: 'horizontal', grow: 'ArrowDown', step: 5,
      value: 33.3, min: 15, max: 85, onResize: vi.fn(),
    });
    expect(props).toMatchObject({
      role: 'separator', tabIndex: 0, 'aria-label': 'Resize panes', 'aria-orientation': 'horizontal',
      'aria-valuenow': 33, 'aria-valuemin': 15, 'aria-valuemax': 85,
    });
  });
});
