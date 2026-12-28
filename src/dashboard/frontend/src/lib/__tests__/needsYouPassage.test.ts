import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  NEEDS_YOU_PASSAGE_ATTR,
  NEEDS_YOU_PASSAGE_MARK_MS,
  consumeNeedsYouPassage,
  findNeedsYouPassageElement,
  reportNeedsYouMessageMissing,
  requestNeedsYouPassage,
  revealNeedsYouPassage,
} from '../needsYouPassage';

const PAN_3290_ITEM = 'PAN-3290 has an empty leftover workspace, remove it or start the issue?';
/** What the server sends to the card: the Markdown of the paragraph. */
const PAN_3290_PASSAGE = '**PAN-3290** has an empty leftover workspace (`workspaces/feature-pan-3290`, no commits, no PR). Remove it, or start the issue?';

function rowWith(html: string): HTMLElement {
  const row = document.createElement('div');
  row.setAttribute('data-search-row-id', 'm41');
  row.innerHTML = html;
  return row;
}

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

  it('finds a passage the server cut, in Markdown, and a table row', () => {
    const long = `${'word one two three four five '.repeat(3)}Should I start <strong>both</strong> fixes in <code>src/lib/a.ts</code>?`;
    const row = rowWith(`<p>Should we wait?</p><p>${long}</p><table><tbody><tr><td>PAN-7001</td><td>pause the rollout</td></tr></tbody></table>`);
    expect(findNeedsYouPassageElement(row, '…three four five Should I start **both** fixes in `src/lib/a.ts`?')?.textContent).toContain('Should I start both');
    expect(findNeedsYouPassageElement(row, 'PAN-7001 · pause the rollout')?.tagName).toBe('TR');
  });

  it('needs 60 % of the words', () => {
    const passage = 'one two three four five six seven eight nine ten';
    expect(findNeedsYouPassageElement(rowWith('<p>one two three four five</p>'), passage)).toBeNull();
    expect(findNeedsYouPassageElement(rowWith('<p>one two three four five six</p>'), passage)?.tagName).toBe('P');
  });

  it('takes the shorter block on a tie', () => {
    const row = rowWith('<p id="long">start both fixes today, or wait for the release</p><p id="short">start both fixes today</p>');
    expect(findNeedsYouPassageElement(row, 'start both fixes today')?.id).toBe('short');
  });

  it('returns null when the item matches nothing', () => {
    const row = buildRow();
    expect(findNeedsYouPassageElement(row, 'PAN-9999 totally unrelated item')).toBeNull();
  });
});

describe('revealNeedsYouPassage (PAN-7710)', () => {
  let root: HTMLElement;
  let outcomes: string[];
  const reveal = (passage: string | null = PAN_3290_PASSAGE) =>
    revealNeedsYouPassage(root, 'm41', passage, (outcome) => outcomes.push(outcome));
  const marked = () => [...root.querySelectorAll(`[${NEEDS_YOU_PASSAGE_ATTR}]`)];

  beforeEach(() => {
    outcomes = [];
    root = document.createElement('div');
    document.body.appendChild(root);
  });
  afterEach(() => root.remove());

  it('scrolls to the passage once, marks it for 6 seconds and reports it', async () => {
    root.appendChild(buildRow());
    reveal();
    await vi.advanceTimersByTimeAsync(20);
    const li = root.querySelector('li')!;
    expect(marked()).toEqual([li]);
    expect(li).toHaveClass('ring-warning');
    expect(outcomes).toEqual(['marked']);

    await vi.advanceTimersByTimeAsync(NEEDS_YOU_PASSAGE_MARK_MS - 200);
    expect(marked()).toEqual([li]);
    await vi.advanceTimersByTimeAsync(400);
    expect(marked()).toEqual([]);
    expect(li).not.toHaveClass('ring-warning');
    expect(li.scrollIntoView).toHaveBeenCalledTimes(1);
    expect(li.scrollIntoView).toHaveBeenCalledWith({ block: 'center' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('scrolls again only when the virtualizer moved the passage out of view', async () => {
    root.appendChild(buildRow());
    const li = root.querySelector('li')!;
    vi.spyOn(root, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 500 } as DOMRect);
    vi.spyOn(li, 'getBoundingClientRect').mockReturnValue({ top: 900, bottom: 940 } as DOMRect);
    reveal();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(li.scrollIntoView).toHaveBeenCalledTimes(2);
  });

  it('marks a passage that renders after its row', async () => {
    const row = rowWith('');
    root.appendChild(row);
    reveal();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(outcomes).toEqual([]);
    row.innerHTML = buildRow().innerHTML;
    await vi.advanceTimersByTimeAsync(200);
    expect(marked()).toEqual([row.querySelector('li')]);
    expect(outcomes).toEqual(['marked']);
  });

  it('marks the new element when React replaced the marked one, without a second scroll', async () => {
    root.appendChild(buildRow());
    reveal();
    await vi.advanceTimersByTimeAsync(1_000);
    root.replaceChildren(buildRow());
    await vi.advanceTimersByTimeAsync(200);
    expect(marked()).toEqual([root.querySelector('li')]);
    expect(Element.prototype.scrollIntoView).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(NEEDS_YOU_PASSAGE_MARK_MS);
    expect(marked()).toEqual([]);
    expect(outcomes).toEqual(['marked']);
  });

  it('reports message-only after 2 seconds without a match, and at once without a passage', async () => {
    root.appendChild(buildRow());
    reveal('something entirely different');
    await vi.advanceTimersByTimeAsync(1_900);
    expect(outcomes).toEqual([]);
    await vi.advanceTimersByTimeAsync(300);
    expect(outcomes).toEqual(['message-only']);
    reveal(null);
    await vi.advanceTimersByTimeAsync(20);
    expect(outcomes).toEqual(['message-only', 'message-only']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the cancel function takes the mark off early, and stops a search without a report', async () => {
    root.appendChild(buildRow());
    const cancel = reveal();
    await vi.advanceTimersByTimeAsync(20);
    cancel();
    expect(marked()).toEqual([]);
    reveal('something entirely different')();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(outcomes).toEqual(['marked']);
  });
});

describe('needs-you passage channel (PAN-6356 D8, PAN-7710)', () => {
  it('hands a request over once, only for its own message', () => {
    requestNeedsYouPassage('m41', PAN_3290_PASSAGE, vi.fn());
    expect(consumeNeedsYouPassage('m99')).toBeNull();
    expect(consumeNeedsYouPassage('m41')?.passage).toBe(PAN_3290_PASSAGE);
    expect(consumeNeedsYouPassage('m41')).toBeNull();
  });

  it('expires after 10 minutes, because reading far back takes many pages', () => {
    const base = Date.now();
    vi.setSystemTime(base);
    requestNeedsYouPassage('m41', null, vi.fn());
    vi.setSystemTime(base + 600_001);
    expect(consumeNeedsYouPassage('m41')).toBeNull();
  });

  it('a missing message is reported and its request stays', () => {
    const onOutcome = vi.fn();
    requestNeedsYouPassage('m41', PAN_3290_PASSAGE, onOutcome);
    reportNeedsYouMessageMissing('m99');
    expect(onOutcome).not.toHaveBeenCalled();
    reportNeedsYouMessageMissing('m41');
    expect(onOutcome).toHaveBeenCalledWith('missing');
    expect(consumeNeedsYouPassage('m41')?.passage).toBe(PAN_3290_PASSAGE);
  });
});
