/**
 * Contrast of text and focus rings against what is really painted behind them (PAN-7134), shared by
 * the specs that check themes. Call `installPainter` once a page has loaded, before `lowContrast` or
 * `window.__paint`.
 */
import type { Page } from '@playwright/test';

declare global {
  interface Window {
    __paint: {
      /** The colors painted on top of each other, bottom first, as one opaque [r, g, b]. */
      over: (colors: string[]) => number[];
      /** Background colors from the page up to and including `el`, bottom first. */
      layers: (el: Element | null) => string[];
      ratio: (a: number[], b: number[]) => number;
      /** The contrast of the element's focus ring with what it is drawn on; 0 when it has none. */
      ring: (el: Element) => number;
      /** The contrast of the element's bottom border with what surrounds it; 0 when it has none. */
      edge: (el: Element) => number;
    };
  }
}

export async function installPainter(page: Page): Promise<void> {
  await page.evaluate(() => {
    const context = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true })!;
    const luminance = (rgb: number[]) => {
      const [r, g, b] = rgb.map((c) => (c / 255 <= 0.03928 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    // Reading the canvas is the slow part, and most elements of a page stand on the same few colors.
    const painted = new Map<string, number[]>();
    const paint: Window['__paint'] = {
      over: (colors) => {
        const key = colors.join();
        const known = painted.get(key);
        if (known) return known;
        context.fillStyle = '#fff';
        context.fillRect(0, 0, 1, 1);
        for (const color of colors) {
          context.fillStyle = color;
          context.fillRect(0, 0, 1, 1);
        }
        const color = [...context.getImageData(0, 0, 1, 1).data].slice(0, 3);
        painted.set(key, color);
        return color;
      },
      layers: (el) => {
        const out: string[] = [];
        for (let node = el; node; node = node.parentElement) out.unshift(getComputedStyle(node).backgroundColor);
        return out;
      },
      ratio: (a, b) => {
        const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y) as [number, number];
        return (high + 0.05) / (low + 0.05);
      },
      edge: (el) => {
        const { borderBottomWidth, borderBottomColor } = getComputedStyle(el);
        const behind = paint.layers(el.parentElement);
        return Number.parseFloat(borderBottomWidth) > 0 ? paint.ratio(paint.over([...behind, borderBottomColor]), paint.over(behind)) : 0;
      },
      ring: (el) => {
        const style = getComputedStyle(el);
        const [around, inside] = [paint.layers(el.parentElement), paint.layers(el)];
        // A box-shadow layer with a spread is a Tailwind ring.
        const rings = style.boxShadow.split(/,(?![^(]*\))/)
          .filter((layer) => /[1-9]\d*px\s*(inset)?$/.test(layer.trim()))
          .map((layer) => ({ color: layer.match(/[a-z-]+\([^)]*\)/)?.[0] ?? 'transparent', behind: layer.includes('inset') ? inside : around }));
        if (style.outlineStyle !== 'none' && Number.parseFloat(style.outlineWidth) > 0) {
          rings.push({ color: style.outlineColor, behind: Number.parseFloat(style.outlineOffset) <= -2 ? inside : around });
        }
        return Math.max(0, ...rings.map(({ color, behind }) => paint.ratio(paint.over([...behind, color]), paint.over(behind))));
      },
    };
    window.__paint = paint;
  });
}

/** What `lowContrast` leaves out, because this painter cannot know its color: faded text and text on a gradient or a picture. */
export const BLENDED = '[data-blended-text]';

/** Every visible text under `root` that has less than 4.5 to 1 with what is painted behind it. Marks the `BLENDED` texts. */
export async function lowContrast(page: Page, root = 'body', skip: readonly string[] = []): Promise<string[]> {
  return page.evaluate(({ rootSelector, extra }) => {
    const { over, layers, ratio } = window.__paint;
    const skipped = ['.xterm', '.monaco-editor', '.shiki', ':disabled', '[aria-disabled="true"]', '.sr-only', 'script', 'style', 'noscript', ...extra].join(',');
    /** A gradient or a picture lies between the text and the first solid background. */
    const onImage = (el: Element) => {
      for (let node: Element | null = el; node; node = node.parentElement) {
        const { backgroundImage, backgroundColor } = getComputedStyle(node);
        if (backgroundImage !== 'none') return true;
        if (backgroundColor.startsWith('rgb(')) return false;
      }
      return false;
    };
    for (const el of document.querySelectorAll('[data-blended-text]')) el.removeAttribute('data-blended-text');
    const found = new Set<string>();
    for (const start of document.querySelectorAll(rootSelector)) {
      const walker = document.createTreeWalker(start, NodeFilter.SHOW_TEXT);
      for (let text = walker.nextNode(); text; text = walker.nextNode()) {
        const el = text.parentElement!;
        if (!text.textContent!.trim() || el.closest(skipped) || !el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
        let faded = false;
        for (let node: Element | null = el; node && !faded; node = node.parentElement) faded = Number(getComputedStyle(node).opacity) < 1;
        if (faded || onImage(el)) {
          el.setAttribute('data-blended-text', '');
          continue;
        }
        const behind = layers(el);
        const [back, front] = [over(behind), over([...behind, getComputedStyle(el).color])];
        const value = ratio(back, front);
        if (value < 4.5) {
          const owner = el.closest('[data-testid]')?.getAttribute('data-testid') ?? el.closest('[data-component]')?.getAttribute('data-component') ?? '';
          found.add(`${value.toFixed(2)}: "${text.textContent!.trim().slice(0, 40)}" rgb(${front.join()}) on rgb(${back.join()}) <${el.tagName.toLowerCase()} class="${el.className}"> in ${owner}`);
        }
      }
    }
    return [...found];
  }, { rootSelector: root, extra: skip });
}

/** What index.css gives an edge. */
const FIELDS = ":is(input:not([type='checkbox'], [type='radio'], [type='range'], [type='file'], [type='color'], [type='hidden']), select, textarea)";

/** Fields whose edge has less than 3 to 1 with what surrounds them. The edge of a field in a frame is the frame's. */
export async function faintEdges(page: Page, skip: readonly string[] = []): Promise<string[]> {
  return page.evaluate(({ fields, skipped }) => [...new Set([...document.querySelectorAll(fields)].flatMap((field) => {
    if (field.matches(':disabled') || field.closest(skipped) || !field.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return [];
    const value = window.__paint.edge(field.closest('.field-frame') ?? field);
    return value < 3 ? [`${value.toFixed(2)}: edge of <${field.tagName.toLowerCase()} class="${field.className}"> "${field.getAttribute('aria-label') ?? field.getAttribute('placeholder') ?? ''}"`] : [];
  }))], { fields: FIELDS, skipped: [...skip, '.xterm', '.monaco-editor'].join(',') });
}
