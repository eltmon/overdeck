import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import fixtureText from '../../../../../../../docs/design/mockups/xbrief/source/all.xbrief.json?raw';
import overdeckText from '../../../../../../../packages/xbrief/test/overdeck.xbrief.json?raw';
import { parse } from '../../../../../../../packages/xbrief/model.mjs';
import { ROW_BOX_HEIGHT } from '../dagRows';
import { DocumentViewer } from './DocumentViewer.jsx';
import { human } from './fields.js';
import { fitRows, fitScale } from './mapView.js';

type Json = Record<string, any>;
const plan = (over: Json = {}, info: Json = {}): Json => ({
  xBRIEFInfo: { version: '0.8', ...info },
  plan: { title: 'Plan', status: 'draft', items: [], ...over },
});
const item = (id: string, over: Json = {}): Json => ({ id, title: `Title ${id}`, status: 'pending', ...over });

function show(doc: Json, props: Partial<Parameters<typeof DocumentViewer>[0]> = {}) {
  return render(<DocumentViewer initial={doc} filename="plan.xbrief.json" modeLabel="Test" {...props} />);
}
const click = (name: string | RegExp) => fireEvent.click(screen.getAllByRole('button', { name })[0]!);
const page = () => document.body.textContent ?? '';

/** The text of every page of the open document: overview, decisions, map, and each item at any depth. */
function readEverything(): string {
  const seen: string[] = [];
  for (const name of [/^Plan overview/, /^Decisions/, /^Dependency map/]) {
    click(name);
    seen.push(page());
  }
  const visit = () => {
    seen.push(page());
    const children = () => document.querySelectorAll<HTMLElement>('main .criterionMain, main .rowlink');
    for (let i = 0; i < children().length; i++) {
      fireEvent.click(children()[i]!);
      visit();
      click('Parent');
    }
  };
  for (let i = 0; i < document.querySelectorAll('nav .item').length; i++) {
    fireEvent.click(document.querySelectorAll<HTMLElement>('nav .item')[i]!);
    visit();
  }
  return seen.join('\n');
}

function leaves(value: unknown, path: string[] = []): Array<[string, unknown]> {
  if (value === null || typeof value !== 'object') return [[path.join('/'), value]];
  return Object.entries(value).flatMap(([key, child]) => leaves(child, [...path, key]));
}

afterEach(cleanup);

describe('DocumentViewer', () => {
  it.each([
    ['0.6', fixtureText],
    ['0.7', fixtureText],
    ['0.8', fixtureText],
    ['0.8 Overdeck', overdeckText],
  ])('shows every value of a fully populated %s document outside the source view', (version, source) => {
    const doc = JSON.parse(source);
    doc.xBRIEFInfo.version = version.split(' ')[0];
    show(parse(JSON.stringify(doc)) as Json, { readOnly: true });
    const text = readEverything();
    const missing = leaves(doc)
      .filter(([, value]) => value !== '' && !text.includes(String(value)) && !text.includes(human(value)))
      .map(([path, value]) => `${path} = ${String(value)}`);
    expect(missing).toEqual([]);
  });

  it('keeps markup, scripts and links in a document inert', () => {
    const hostile = '<img src=x onerror="window.pwned=1"><script>window.pwned=1</script>';
    const link = 'javascript:window.pwned=1';
    show(
      plan({
        title: hostile,
        narratives: { [hostile]: hostile },
        references: [{ uri: link, type: 'x-xbrief/plan', label: hostile }],
        metadata: { [hostile]: { [hostile]: [hostile, link] } },
        autoDecisions: [{ summary: hostile, rationale: hostile }],
        items: [
          item('a', { title: hostile, narrative: { Action: hostile }, metadata: { verify_commands: [hostile], files_scope: [link] } }),
          item('b', { title: hostile }),
        ],
        edges: [{ from: 'a', to: 'b', type: 'blocks' }],
      }),
      { modeLabel: hostile },
    );
    const text = readEverything();
    expect(text).toContain(hostile);
    expect(document.querySelectorAll('img, script, a, iframe, object, embed')).toHaveLength(0);
    expect((window as unknown as Json)['pwned']).toBeUndefined();
  });

  it('offers no editing control in read-only mode', () => {
    show(JSON.parse(fixtureText), { readOnly: true });
    readEverything();
    expect(screen.queryAllByRole('button', { name: /^(Edit|Add|Manage|Organize)/ })).toHaveLength(0);
    click(/^Document source/);
    expect(screen.getByRole('textbox', { name: 'Document source' })).toHaveAttribute('readonly');
    expect(screen.queryByRole('button', { name: 'Apply changes' })).toBeNull();
  });

  it('opens a document of an unknown version read-only and says why', () => {
    show(parse(JSON.stringify(plan({}, { version: '0.9' }))) as Json, { onSave: vi.fn() });
    expect(page()).toContain('Version 0.9 is not supported');
    expect(screen.queryAllByRole('button', { name: /^Edit/ })).toHaveLength(0);
  });

  it('shows the derived status of an auto container', () => {
    show(plan({ items: [item('g', { type: 'group', status: 'auto', items: [item('g.1', { status: 'running' })] })] }));
    expect(page()).toContain('Auto · Running');
  });

  it('shows what an ID rename breaks and updates the links before applying it', async () => {
    const save = vi.fn(async (_doc: unknown) => {});
    const doc = plan({ items: [item('a'), item('b')], edges: [{ from: 'a', to: 'b', type: 'blocks' }] });
    show(doc, { onSave: save });
    click('Edit item');
    fireEvent.change(screen.getByLabelText('Id'), { target: { value: 'z' } });
    expect(screen.getByRole('status')).toHaveTextContent('a → b will use z');
    click('Apply changes');
    expect(screen.getByRole('alert')).toHaveTextContent('points to a missing item');
    click('Update links');
    click('Apply changes');
    click('Review & save');
    expect(save).not.toHaveBeenCalled();
    click('Save to file');
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![0]).toEqual(plan({ items: [{ ...doc['plan'].items[0], id: 'z' }, item('b')], edges: [{ from: 'z', to: 'b', type: 'blocks' }] }));
  });

  it('gives a duplicated work item and its children new IDs', () => {
    const onDraft = vi.fn();
    show(plan({ items: [item('a', { items: [item('a.1')] })] }), { onDraft });
    click(/^Plan overview/);
    click('Organize work items');
    fireEvent.click(screen.getAllByTitle('Duplicate entry').at(-1)!);
    click('Apply changes');
    const ids = (onDraft.mock.lastCall![0] as Json)['plan'].items.map((i: Json) => [i['id'], i['items'][0].id]);
    expect(ids).toEqual([['a', 'a.1'], ['a-copy', 'a-copy.1']]);
  });

  it('finds a field by name, shows its path, and never turns an empty number into zero', () => {
    const onDraft = vi.fn();
    show(plan({ items: [item('a', { percentComplete: 40, sequence: 3 })] }), { onDraft });
    click('Edit item');
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getAllByText('Plan › Work items › a')).not.toHaveLength(0);
    fireEvent.change(dialog.getByLabelText('Find a field'), { target: { value: 'percent' } });
    expect(dialog.queryByLabelText('Title')).toBeNull();
    const field = dialog.getByLabelText('Percent Complete');
    fireEvent.change(field, { target: { value: '' } });
    fireEvent.blur(field);
    expect(field).toHaveValue(40);
    fireEvent.change(field, { target: { value: '55' } });
    click('Apply changes');
    expect((onDraft.mock.lastCall![0] as Json)['plan'].items[0].percentComplete).toBe(55);
  });

  it('keeps an exact timestamp and lets the picker write UTC', () => {
    const created = '2026-01-02T03:04:05.678+02:00';
    const onDraft = vi.fn();
    show(plan({ created }), { onDraft });
    click('Edit Revision history');
    expect(screen.getByRole('textbox', { name: 'Created' })).toHaveValue(created);
    fireEvent.change(screen.getByLabelText('Pick created'), { target: { value: '2026-05-06T07:08' } });
    click('Apply changes');
    expect((onDraft.mock.lastCall![0] as Json)['plan'].created).toBe(new Date('2026-05-06T07:08').toISOString().replace('.000Z', 'Z'));
  });

  it('keeps the draft when a save is refused, and undo and reset return to the saved document', async () => {
    const onDraft = vi.fn();
    show(plan({ items: [item('a')] }), { onDraft, onSave: async () => { throw new Error('The file changed on disk.'); } });
    click('Edit item');
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Mine' } });
    click('Apply changes');
    click('Review & save');
    click('Save to file');
    expect(await screen.findByRole('alert')).toHaveTextContent('The file changed on disk.');
    expect((onDraft.mock.lastCall![0] as Json)['plan'].items[0].title).toBe('Mine');
    click('Close');
    click('Undo');
    expect(onDraft.mock.lastCall![0]).toBeNull();
    expect(screen.queryByRole('button', { name: 'Review & save' })).toBeNull();
  });
});

describe('the dependency map', () => {
  const linked = plan({ items: [item('a'), item('b'), item('c')], edges: [{ from: 'a', to: 'b', type: 'blocks' }] });
  const box = (id: string) => document.querySelector<HTMLElement>(`[data-node-id="${id}"]`)!;
  /** Left and top of a box: HTML from top to bottom, SVG from left to right. */
  const corner = (id: string) => {
    const rect = box(id).querySelector('rect');
    const { left, top } = box(id).parentElement!.style;
    return rect ? ['x', 'y'].map((name) => Number(rect.getAttribute(name))) : [parseFloat(left), parseFloat(top)];
  };
  const showMap = () => {
    show(linked);
    click(/^Dependency map/);
  };
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it.each([
    ['Top to bottom', '[data-edge][data-tone="strong"]'],
    ['Left to right', 'path.lit'],
  ])('%s: marks the links and neighbors of the box under the pointer or with focus, and opens its item', (direction, lit) => {
    showMap();
    click(direction);
    const litLinks = () => document.querySelectorAll(lit).length;
    expect(box('a')).toHaveClass('focus');
    expect(litLinks()).toBe(1);
    fireEvent.mouseEnter(box('c'));
    expect(litLinks()).toBe(0);
    fireEvent.mouseLeave(box('c'));
    act(() => box('b').focus());
    expect(litLinks()).toBe(1);
    expect(box('b')).toHaveClass('focus');
    expect(box('a')).toHaveClass('near');
    expect(box('c')).not.toHaveClass('near');
    // Enter clicks a real button by itself; the SVG box needs its own key handler.
    if (direction === 'Top to bottom') expect(box('b').tagName).toBe('BUTTON');
    if (direction === 'Top to bottom') fireEvent.click(box('b'));
    else fireEvent.keyDown(box('b'), { key: 'Enter' });
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Title b');
  });

  it('runs from top to bottom by default', () => {
    showMap();
    expect(screen.getByRole('button', { name: 'Top to bottom' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Left to right' })).toHaveAttribute('aria-pressed', 'false');
    expect(corner('b')[1]).toBeGreaterThan(corner('a')[1]! + ROW_BOX_HEIGHT);
  });

  it('remembers left to right for the next viewer', () => {
    showMap();
    click('Left to right');
    expect(corner('b')[0]).toBeGreaterThan(corner('a')[0]! + 176);
    expect(localStorage.getItem('overdeck.xbrief.mapDirection')).toBe('right');
    cleanup();
    showMap();
    expect(screen.getByRole('button', { name: 'Left to right' })).toHaveAttribute('aria-pressed', 'true');
    expect(corner('b')[0]).toBeGreaterThan(corner('a')[0]! + 176);
  });

  it('still turns the map when the browser refuses storage', () => {
    const refuse = () => {
      throw new Error('denied');
    };
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(refuse);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(refuse);
    showMap();
    expect(screen.getByRole('button', { name: 'Top to bottom' })).toHaveAttribute('aria-pressed', 'true');
    click('Left to right');
    expect(corner('b')[0]).toBeGreaterThan(corner('a')[0]! + 176);
  });

  it('fits the whole map, but never below readable text or above 135%', () => {
    const box = { width: 1100, height: 880 };
    expect(fitScale({ width: 212, height: 90 }, box)).toBe(1.35);
    expect(fitScale({ width: 1000, height: 100 }, box)).toBeCloseTo(1.1);
    expect(fitScale({ width: 100, height: 800 }, box)).toBeCloseTo(1.1);
    expect(fitScale({ width: 2434, height: 190 }, box)).toBe(1);
    expect(fitScale({ width: 212, height: 1090 }, box)).toBe(1);
  });

  it('grows a map from top to bottom only while it stays whole and wraps no step more', () => {
    const box = { width: 1100, height: 600 };
    expect(fitRows(() => 200, 2, box)).toBe(1.35);
    // 4 boxes need 1,018 px, so 105% (1,048 px) is the most.
    expect(fitRows(() => 200, 4, box)).toBe(1.05);
    // A step of 9 wraps at any zoom; it may keep its 4 a row.
    expect(fitRows(() => 200, 9, box)).toBe(1.05);
    expect(fitRows(() => 500, 1, box)).toBe(1.2);
    expect(fitRows(() => 900, 1, box)).toBe(1);
  });

  it('starts at Fit, and the percentages follow it', () => {
    showMap();
    const zoom = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Zoom' });
    expect(zoom).toHaveValue('fit');
    expect([...zoom.options].map((option) => option.textContent)).toEqual(['Fit', '22%', '40%', '72%', '100%', '135%']);
    click('Left to right');
    const width = () => document.querySelector<HTMLElement>('.diagram')!.style.width;
    fireEvent.change(zoom, { target: { value: '0.4' } });
    expect(parseFloat(width())).toBeCloseTo(480 * 0.4);
    fireEvent.change(zoom, { target: { value: 'fit' } });
    expect(width()).toBe('480px');
  });

  it('shows an id only where it fits its box', () => {
    show(plan({ items: [item('thirteen-char'), item('fourteen-chars')] }));
    click(/^Dependency map/);
    expect(box('fourteen-chars').textContent).toContain('fourteen-chars · waiting');
    click('Left to right');
    expect(box('thirteen-char').textContent).toContain('thirteen-char · waiting');
    expect(box('fourteen-chars').textContent).not.toContain('fourteen-chars ·');
  });

  it('opens an item that has no id', () => {
    show(plan({ items: [item('a'), { title: 'Nameless', status: 'running' }] }));
    click(/^Dependency map/);
    expect(box('@1').textContent).toBe('Nameless ●happening now');
    fireEvent.click(box('@1'));
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Nameless');
  });
});

describe('the place of the viewer', () => {
  const two = (over: Json = {}) =>
    plan({ items: [item('a'), item('b', { items: [item('b1')], ...over })], autoDecisions: [{ summary: 'Chosen' }] });
  const heading = () => screen.getByRole('heading', { level: 1 }).textContent;
  const windowButton = () => screen.queryByRole('button', { name: 'Open in its own window' });
  const second = ['plan', 'items', '1'];

  it('opens at the given item, child item, page and zoom', () => {
    show(two(), { place: { page: 'item', path: second, zoom: 'fit' } });
    expect(heading()).toBe('Title b');
    cleanup();
    show(two(), { place: { page: 'item', path: [...second, 'items', '0'], zoom: 'fit' } });
    expect(heading()).toBe('Title b1');
    cleanup();
    show(two(), { place: { page: 'decisions', path: second, zoom: 'fit' } });
    expect(heading()).toBe('Decisions');
    cleanup();
    show(two(), { place: { page: 'map', path: second, zoom: 0.72 } });
    expect(screen.getByRole('combobox', { name: 'Zoom' })).toHaveValue('0.72');
    expect(document.querySelector('[data-node-id="b"]')).toHaveClass('focus');
  });

  it('ignores an item that is not in the plan and a zoom it does not offer', () => {
    const missing = ['plan', 'items', '9'];
    show(two(), { place: { page: 'item', path: missing, zoom: 'fit' } });
    expect(heading()).toBe('Title a');
    cleanup();
    show(two(), { place: { page: 'map', path: missing, zoom: 0.5 } });
    expect(heading()).toBe('Dependency map');
    expect(screen.getByRole('combobox', { name: 'Zoom' })).toHaveValue('fit');
  });

  it('hands its place to the host, and says whether there are edits', () => {
    const onOpenWindow = vi.fn();
    show(two(), { onOpenWindow, place: { page: 'item', path: second, zoom: 'fit' } });
    fireEvent.click(windowButton()!);
    expect(onOpenWindow).toHaveBeenLastCalledWith({ page: 'item', path: second, zoom: 'fit' }, false);
    click(/^Dependency map/);
    fireEvent.change(screen.getByRole('combobox', { name: 'Zoom' }), { target: { value: '0.72' } });
    fireEvent.click(windowButton()!);
    expect(onOpenWindow).toHaveBeenLastCalledWith({ page: 'map', path: second, zoom: 0.72 }, false);
    fireEvent.click(document.querySelector('[data-node-id="b"]')!);
    click('Edit item');
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Mine' } });
    click('Apply changes');
    fireEvent.click(windowButton()!);
    expect(onOpenWindow).toHaveBeenLastCalledWith({ page: 'item', path: second, zoom: 0.72 }, true);
  });

  it('has no window button without a host for it, or over another opened file', () => {
    show(two());
    expect(windowButton()).toBeNull();
    cleanup();
    show(two(), { onOpenWindow: vi.fn(), copy: { name: 'other.json', base: two() } });
    expect(windowButton()).toBeNull();
  });

  it('follows the document of a read-only host and stays on its item', () => {
    const props = { filename: 'plan.json', modeLabel: 'Test', readOnly: true, place: { page: 'item' as const, path: second, zoom: 'fit' as const } };
    const { rerender } = render(<DocumentViewer {...props} initial={two()} />);
    expect(document.querySelector('.state')).toHaveTextContent('Pending');
    rerender(<DocumentViewer {...props} initial={two({ status: 'running', title: 'Renamed' })} />);
    expect(heading()).toBe('Renamed');
    expect(document.querySelector('.state')).toHaveTextContent('Running');
  });

  it('does not replace the document of a viewer that can edit', () => {
    const props = { filename: 'plan.json', modeLabel: 'Test' };
    const { rerender } = render(<DocumentViewer {...props} initial={two()} />);
    rerender(<DocumentViewer {...props} initial={plan({ items: [item('z')] })} />);
    expect(heading()).toBe('Title a');
  });
});
