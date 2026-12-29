// @vitest-environment happy-dom
/** PAN-7943: the picture React draws is the one index.html and the system's launch screen draw. */
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { LAUNCH_COLORS, LAUNCH_MARK, LAUNCH_MARK_VIEWBOX, launchArtHtml } from '../launchArt';
import { NativeLaunchArt } from '../NativeLaunchArt';

afterEach(cleanup);

function parsed(html: string): HTMLElement {
  const host = document.createElement('div');
  host.innerHTML = html;
  return host.firstElementChild as HTMLElement;
}

/** Tag, attributes and children, so attribute order does not count. */
function shape(el: Element): unknown {
  const attributes = Object.fromEntries([...el.attributes].map((a) => [a.name.toLowerCase(), a.value] as const).sort());
  return { tag: el.tagName.toLowerCase(), attributes, children: [...el.children].map(shape) };
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((at) => {
    const c = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

describe('NativeLaunchArt', () => {
  it('draws the same markup as the first paint of index.html', () => {
    const { container } = render(<NativeLaunchArt />);
    expect(shape(container.firstElementChild!)).toEqual(shape(parsed(launchArtHtml().art)));
  });

  it('is one picture, hidden from a screen reader, with no text and no control', () => {
    const { container } = render(<NativeLaunchArt />);
    expect(container.querySelectorAll('svg')).toHaveLength(1);
    expect(container.firstElementChild!.getAttribute('aria-hidden')).toBe('true');
    expect(container.textContent).toBe('');
    expect(container.querySelector('button, a, input, [tabindex]')).toBeNull();
  });

  it('centers the ring and keeps every part inside the mark, so nothing is cropped', () => {
    const { ring, hub, satellite } = LAUNCH_MARK;
    for (const part of [ring, hub]) expect([part.cx, part.cy]).toEqual([LAUNCH_MARK_VIEWBOX / 2, LAUNCH_MARK_VIEWBOX / 2]);
    for (const part of [{ ...ring, r: ring.r + ring.strokeWidth / 2 }, hub, satellite]) {
      for (const center of [part.cx, part.cy]) {
        expect(center - part.r).toBeGreaterThanOrEqual(0);
        expect(center + part.r).toBeLessThanOrEqual(LAUNCH_MARK_VIEWBOX);
      }
    }
  });

  it.each(['light', 'dark'] as const)('gives the page the %s colors, with a ring of at least 3 to 1', (mode) => {
    const style = document.createElement('style');
    style.textContent = launchArtHtml().style;
    document.head.append(style);
    document.documentElement.classList.toggle('dark', mode === 'dark');
    const colors = LAUNCH_COLORS[mode];
    try {
      const root = getComputedStyle(document.documentElement);
      expect(root.getPropertyValue('--launch-background')).toBe(colors.background);
      expect(root.getPropertyValue('--launch-ring')).toBe(colors.ring);
      expect(root.getPropertyValue('--launch-satellite')).toBe(colors.satellite);
    } finally {
      style.remove();
      document.documentElement.classList.remove('dark');
    }
    const [hi, lo] = [luminance(colors.background), luminance(colors.ring)].sort((a, b) => b - a);
    expect((hi! + 0.05) / (lo! + 0.05)).toBeGreaterThanOrEqual(3);
  });
});
