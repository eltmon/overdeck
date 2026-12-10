import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  NEEDS_YOU_PASSAGE_ATTR,
  NEEDS_YOU_PASSAGE_FLASH_MS,
  consumeNeedsYouPassage,
  findNeedsYouPassageElement,
  pickNeedsYouBlock,
  requestNeedsYouPassage,
  revealNeedsYouPassage,
} from '../needsYouPassage';

const PAN_3290_ITEM = 'PAN-3290 has an empty leftover workspace, remove it or start the issue?';

function buildRow(): HTMLElement {
  const row = document.createElement('div');
  row.setAttribute('data-search-row-id', 'm41');
  row.innerHTML = [
    '<ul>',
    '<li>PAN-3290 has an empty leftover workspace (workspaces/feature-pan-3290, no commits, no PR). Remove it, or start the issue?</li>',
    '<li>PAN-6340 merged; the deploy ran clean.</li>',
    '</ul>',
    '<p>Bookmarks: PAN-6351 shipped the hover affordance on messages and a Bookmarks button in the conversation header.',
    'flywheel-tick: tick=41 pick=none phase=watch in-flight=none needs-you=PAN-3290 has an empty leftover workspace, remove it or start the issue?</p>',
  ].join('');
  return row;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(
    (cb) => window.setTimeout(() => cb(performance.now()), 16) as unknown as number,
  );
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((handle) => window.clearTimeout(handle));
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('pickNeedsYouBlock (PAN-6356, mirrors src/lib/flywheel/tick-marker.ts)', () => {
  it('picks the block that names the item\'s ID over the bookmarks paragraph', () => {
    const blocks = [
      'PAN-3290 has an empty leftover workspace, remove it or start the issue?',
      'PAN-6340 merged; the deploy ran clean.',
      'Bookmarks: PAN-6351 shipped the hover affordance on messages.',
    ];
    expect(pickNeedsYouBlock(blocks, PAN_3290_ITEM)).toEqual({ index: 0, anchor: 0 });
  });

  it('returns null when no block qualifies', () => {
    expect(pickNeedsYouBlock(['totally unrelated text'], 'PAN-9999 fix the widget')).toBeNull();
  });
});

describe('findNeedsYouPassageElement (PAN-6356 FR-8)', () => {
  it('returns the PAN-3290 li, not the bookmarks p that renders the tick line', () => {
    const row = buildRow();
    const element = findNeedsYouPassageElement(row, PAN_3290_ITEM);
    expect(element?.tagName).toBe('LI');
    expect(element?.textContent).toContain('PAN-3290 has an empty leftover workspace');
  });

  it('also finds the passage when the tick line is its own p', () => {
    const row = document.createElement('div');
    row.setAttribute('data-search-row-id', 'm41');
    row.innerHTML = [
      '<ul><li>PAN-3290 has an empty leftover workspace, remove it or start the issue?</li></ul>',
      '<p>flywheel-tick: tick=41 pick=none phase=watch in-flight=none needs-you=PAN-3290 has an empty leftover workspace, remove it or start the issue?</p>',
    ].join('');
    const element = findNeedsYouPassageElement(row, PAN_3290_ITEM);
    expect(element?.tagName).toBe('LI');
  });

  it('returns the p inside a li when the li only wraps a p', () => {
    const row = document.createElement('div');
    row.setAttribute('data-search-row-id', 'm41');
    row.innerHTML = '<ul><li><p>PAN-3290 has an empty leftover workspace, remove it or start the issue?</p></li></ul>';
    const element = findNeedsYouPassageElement(row, PAN_3290_ITEM);
    expect(element?.tagName).toBe('P');
  });

  it('does not let a parent li combine a nested list\'s text and beat it (CodeRabbit)', () => {
    const row = document.createElement('div');
    row.setAttribute('data-search-row-id', 'm41');
    row.innerHTML = [
      '<ul>',
      '<li>Summary:<ul><li>PAN-3290: status only.</li><li>Remove empty leftover workspace?</li></ul></li>',
      '<li>PAN-3290 remove empty leftover workspace?</li>',
      '</ul>',
    ].join('');
    const element = findNeedsYouPassageElement(row, 'PAN-3290 remove empty leftover workspace?');
    expect(element?.textContent).toBe('PAN-3290 remove empty leftover workspace?');
  });

  it('matches an item word containing a Unicode letter (CodeRabbit)', () => {
    const row = document.createElement('div');
    row.setAttribute('data-search-row-id', 'm41');
    row.innerHTML = '<p>Please review café settings before merging.</p>';
    const element = findNeedsYouPassageElement(row, 'review café settings');
    expect(element?.tagName).toBe('P');
  });

  it('returns null when the item matches nothing', () => {
    const row = buildRow();
    expect(findNeedsYouPassageElement(row, 'PAN-9999 totally unrelated item')).toBeNull();
  });
});

describe('revealNeedsYouPassage (PAN-6356 FR-6, FR-7, D7, D9)', () => {
  it('marks the passage, scrolls it to centre, and clears it after the flash duration', async () => {
    const root = document.createElement('div');
    root.appendChild(buildRow());
    document.body.appendChild(root);

    revealNeedsYouPassage(root, 'm41', PAN_3290_ITEM);
    await vi.advanceTimersByTimeAsync(20);

    const li = root.querySelector('li')!;
    const bookmarksP = root.querySelector('p')!;
    expect(li).toHaveAttribute(NEEDS_YOU_PASSAGE_ATTR, 'true');
    expect(li.classList.contains('bg-amber-300/40')).toBe(true);
    expect(bookmarksP.hasAttribute(NEEDS_YOU_PASSAGE_ATTR)).toBe(false);
    expect(li.scrollIntoView).toHaveBeenCalledWith({ block: 'center' });

    await vi.advanceTimersByTimeAsync(NEEDS_YOU_PASSAGE_FLASH_MS);
    expect(li.hasAttribute(NEEDS_YOU_PASSAGE_ATTR)).toBe(false);
    expect(li.classList.contains('bg-amber-300/40')).toBe(false);

    document.body.removeChild(root);
  });

  it('the cancel function removes the highlight early', async () => {
    const root = document.createElement('div');
    root.appendChild(buildRow());
    document.body.appendChild(root);

    const cancel = revealNeedsYouPassage(root, 'm41', PAN_3290_ITEM);
    await vi.advanceTimersByTimeAsync(20);
    const li = root.querySelector('li')!;
    expect(li.hasAttribute(NEEDS_YOU_PASSAGE_ATTR)).toBe(true);

    cancel();
    expect(li.hasAttribute(NEEDS_YOU_PASSAGE_ATTR)).toBe(false);

    document.body.removeChild(root);
  });

  it('gives up without error when the row never renders within 10 frames', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);

    expect(() => revealNeedsYouPassage(root, 'never-renders', PAN_3290_ITEM)).not.toThrow();
    await vi.advanceTimersByTimeAsync(16 * 11);
    expect(root.querySelector(`[${NEEDS_YOU_PASSAGE_ATTR}]`)).toBeNull();

    document.body.removeChild(root);
  });
});

describe('needs-you passage channel (PAN-6356 D8)', () => {
  it('consumes a request once and returns null afterward', () => {
    requestNeedsYouPassage('m41', PAN_3290_ITEM);
    expect(consumeNeedsYouPassage('m41')).toBe(PAN_3290_ITEM);
    expect(consumeNeedsYouPassage('m41')).toBeNull();
  });

  it('a mismatched id returns null and keeps the slot', () => {
    requestNeedsYouPassage('m41', PAN_3290_ITEM);
    expect(consumeNeedsYouPassage('m99')).toBeNull();
    expect(consumeNeedsYouPassage('m41')).toBe(PAN_3290_ITEM);
  });

  it('expires after 60 seconds', () => {
    const base = Date.now();
    vi.setSystemTime(base);
    requestNeedsYouPassage('m41', PAN_3290_ITEM);
    vi.setSystemTime(base + 60_001);
    expect(consumeNeedsYouPassage('m41')).toBeNull();
  });
});
