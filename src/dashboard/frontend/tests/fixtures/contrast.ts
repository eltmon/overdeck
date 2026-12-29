/** Text contrast as painted, for the specs that check themes (PAN-7198, PAN-7978). `npm run build` first. */
import type { Locator } from '@playwright/test';

/**
 * Contrast of an element's text against what is behind it, through the shadow root. An SVG text stands on its box.
 * It runs in the page, so it uses nothing from outside itself.
 */
export function contrastOf(element: Element): number {
  const context = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
  const paint = (color: string) => { context.fillStyle = color; context.fillRect(0, 0, 1, 1); };
  const luminance = () => {
    const [r, g, b] = [...context.getImageData(0, 0, 1, 1).data].map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const behind: string[] = [];
  for (let node: Element | null = element; node;) {
    behind.unshift(getComputedStyle(node).backgroundColor);
    const root = node.getRootNode();
    node = node.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
  }
  paint('white');
  behind.forEach(paint);
  const box = element.closest('g[data-node-id]')?.querySelector('rect');
  if (box) paint(getComputedStyle(box).fill);
  const back = luminance();
  const style = getComputedStyle(element);
  paint(box ? style.fill : style.color);
  const front = luminance();
  return (Math.max(back, front) + 0.05) / (Math.min(back, front) + 0.05);
}

export function contrast(target: Locator): Promise<number> {
  return target.first().evaluate(contrastOf);
}
