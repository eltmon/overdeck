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

/** The text of every page of the open document: overview, expected behavior, decisions, map, and each item at any depth. */
function readEverything(): string {
  const seen: string[] = [];
  for (const name of [/^Plan overview/, /^Expected behavior/, /^Decisions/, /^Dependency map/, /^Readiness/]) {
    // Only a plan with the field has that page.
    if (!screen.queryAllByRole('button', { name }).length) continue;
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

  it('shows no row for a field the plan does not have', () => {
    show(plan({ author: 'agent:x' }), { readOnly: true });
    expect(page()).toContain('agent:x');
    expect(document.querySelectorAll('main .fold dt')).toHaveLength(0);
    cleanup();
    show(plan({ uid: 'f47ac10b', sequence: 3 }), { readOnly: true });
    expect([...document.querySelectorAll('main .fold dt')].map((label) => label.textContent)).toEqual(['Uid', 'Sequence']);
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

  describe('live statuses and following the plan', () => {
    const criterion = (id: string, over: Json = {}) => item(id, { metadata: { kind: 'acceptance_criterion' }, ...over });
    const two = (over: Json = {}) => plan({
      items: [item('a', { priority: 'high', metadata: { difficulty: 'medium' }, items: [criterion('a.1'), criterion('a.2')] }), item('b', over)],
      edges: [{ from: 'a', to: 'b', type: 'blocks' }],
    });
    const viewer = (props: Json) => (
      <DocumentViewer initial={props['initial']} filename="p.json" modeLabel="Test" {...props} />
    );
    const row = (n: number) => document.querySelectorAll<HTMLElement>('nav .item')[n]!;
    const heading = () => document.querySelector('main h1')?.textContent;

    it('shows the live status on the item page and in the list, with the criteria count', () => {
      show(two(), { readOnly: true, statuses: { a: 'in_progress', 'a.1': 'completed', 'a.2': 'failed', b: 'cancelled' } });
      expect(document.querySelector('main .state')).toHaveTextContent('In progress');
      expect(document.querySelector('main .state .mark')).toHaveClass('in_progress', 'lucide-circle-dot');
      expect(row(0).querySelector('.mark')).toHaveClass('in_progress', 'lucide-circle-dot');
      expect(row(0)).toHaveTextContent('1/2');
      expect(row(0)).toHaveAttribute('title', 'Title a · In progress · high · medium');
      expect([...document.querySelectorAll('.criterion .mark')].map((mark) => mark.classList.contains('lucide-circle-alert'))).toEqual([false, true]);
      expect(row(1).querySelector('.mark')).toHaveClass('lucide-circle-slash');
      expect(row(1)).toHaveAttribute('title', 'Title b · Cancelled');
    });

    it('rolls the live statuses of the children up into an auto container', () => {
      const doc = plan({ items: [item('g', { type: 'group', status: 'auto', items: [item('g.1'), item('g.2')] })] });
      show(doc, { statuses: { 'g.1': 'in_progress', 'g.2': 'completed' } });
      expect(document.querySelector('main .state')).toHaveTextContent('Auto · Running');
    });

    it('shows a status that the draft changed instead of the live one, and never exports the live one', () => {
      const initial = two();
      const draft = two();
      draft['plan'].items[0].status = 'blocked';
      const onDraft = vi.fn();
      show(initial, { draft, onDraft, statuses: { a: 'completed', b: 'completed' } });
      expect(document.querySelector('main .state')).toHaveTextContent('Blocked');
      expect(row(1).querySelector('.mark')).toHaveClass('completed');
      expect(JSON.stringify(onDraft.mock.lastCall![0])).not.toContain('completed');
    });

    it('follows a new document on the page, item, search and zoom the user is on', () => {
      const view = render(viewer({ initial: two(), readOnly: true, follow: true }));
      fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'b' } });
      click(/^Dependency map/);
      fireEvent.change(screen.getByLabelText('Zoom'), { target: { value: '0.4' } });
      fireEvent.click(row(row(0).textContent!.includes('Title b') ? 0 : 1));
      expect(heading()).toBe('Title b');

      view.rerender(viewer({ initial: two({ title: 'New b' }), readOnly: true, follow: true }));
      expect(heading()).toBe('New b');
      expect(screen.getByRole('searchbox')).toHaveValue('b');
      click(/^Dependency map/);
      expect(screen.getByLabelText('Zoom')).toHaveValue('0.4');
      view.rerender(viewer({ initial: two({ title: 'Newer b' }), readOnly: true, follow: true }));
      expect(document.querySelector('.mapwrap')).toHaveTextContent('Newer b');
    });

    it('shows a new draft in a followed reader, and the overview when the selected item is gone', () => {
      const initial = two();
      const view = render(viewer({ initial, readOnly: true, follow: true }));
      fireEvent.click(row(1));
      view.rerender(viewer({ initial, draft: two({ title: 'Edited b' }), readOnly: true, follow: true }));
      expect(heading()).toBe('Edited b');
      view.rerender(viewer({ initial, draft: plan({ title: 'Short plan', items: [item('a')] }), readOnly: true, follow: true }));
      expect(heading()).toBe('Short plan');
    });

    it('keeps the unsaved edits of an editor that follows, and follows while there are none', () => {
      const onDraft = vi.fn();
      const props = { follow: true, onDraft };
      const view = render(viewer({ initial: two(), ...props }));
      view.rerender(viewer({ initial: plan({ items: [item('a', { title: 'From disk' })] }), ...props }));
      expect(heading()).toBe('From disk');
      click('Edit item');
      fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Mine' } });
      click('Apply changes');
      view.rerender(viewer({ initial: two(), ...props }));
      expect(heading()).toBe('Mine');
    });

    it('has no way to open another file over a followed plan', () => {
      show(two(), { readOnly: true, follow: true });
      expect(screen.queryByRole('button', { name: 'Open file' })).toBeNull();
      cleanup();
      show(two(), { readOnly: true });
      expect(screen.getByRole('button', { name: 'Open file' })).toBeInTheDocument();
    });

    it('closes without asking when the host keeps the draft', () => {
      const ask = vi.fn(() => false);
      vi.stubGlobal('confirm', ask);
      const onClose = vi.fn();
      const draft = two({ title: 'Mine' });
      show(two(), { draft, onClose, keepsDraft: true });
      click('Close document');
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(ask).not.toHaveBeenCalled();
      cleanup();
      show(two(), { draft, onClose });
      click('Close document');
      expect(ask).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);
      vi.unstubAllGlobals();
    });

    it('opens on the page the host names', () => {
      show(two(), { initialPage: 'map' });
      expect(heading()).toBeUndefined();
      expect(document.querySelector('.mapwrap')).toBeInTheDocument();
      cleanup();
      show(two(), { initialPage: 'plan' });
      expect(heading()).toBe('Plan');
    });
  });

  describe('the dependency map', () => {
    const boxes = () => [...document.querySelectorAll('[data-node-id]')];
    const criterion = (id: string) => item(id, { metadata: { kind: 'acceptance_criterion' } });

    it('paints each box by its status', () => {
      const status: Record<string, string> = {
        draft: 'waiting', proposed: 'waiting', approved: 'waiting', pending: 'waiting', cancelled: 'waiting',
        completed: 'done', running: 'in-progress', in_progress: 'in-progress', blocked: 'blocked', failed: 'blocked',
      };
      const names = Object.keys(status);
      show(plan({ items: names.map((name) => item(name)) }), {
        initialPage: 'map', readOnly: true, statuses: Object.fromEntries(names.map((name) => [name, name])),
      });
      expect(Object.fromEntries(boxes().map((box) => [box.getAttribute('data-node-id'), box.getAttribute('data-status')]))).toEqual(status);
    });

    it('says who or how hard an item is and how many checks it has, and marks a cancelled one', () => {
      const checks = [criterion('a.1'), criterion('a.2'), criterion('a.3')];
      show(plan({
        items: [
          item('a', { metadata: { difficulty: 'medium', kind: 'docs' }, items: checks }),
          item('b', { status: 'cancelled', metadata: { kind: 'docs' }, items: [criterion('b.1')] }),
          item('an-id-with-twenty-characters', { metadata: { model: 'claude-opus' } }),
        ],
      }), { initialPage: 'map' });
      const lines = boxes().map((box) => box.querySelector('span')?.textContent);
      expect(lines).toEqual(['a · medium · 3 checks', 'b · docs · 1 check', 'an-id-with-twenty-characters · claude-opus']);
      expect(boxes()[1]).toHaveTextContent('Title b (cancelled)');
    });

    it('explains the colors', () => {
      show(plan({ items: [item('a')] }), { initialPage: 'map' });
      expect([...document.querySelectorAll('.legend > span')].map((entry) => entry.textContent)).toEqual([
        'done', 'happening now', 'waiting its turn', 'needs attention',
      ]);
    });
  });

  describe('readiness and progress', () => {
    const four = () => plan({
      items: [item('done'), item('running'), item('ready'), item('waiting')],
      edges: [{ from: 'running', to: 'waiting', type: 'blocks' }],
    });

    it('shows how far the plan is on the overview and the map, only with live statuses', () => {
      show(four(), { initialPage: 'plan', statuses: { done: 'completed', running: 'in_progress' } });
      const progress = () => screen.getByRole('group', { name: 'Plan progress' });
      for (const text of ['1 of 4 items complete', '1 happening now', '1 ready', '1 waiting on edges', '2 execution lanes']) {
        expect(progress()).toHaveTextContent(text);
      }
      expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '25');
      click(/^Dependency map/);
      expect(progress()).toBeInTheDocument();
      cleanup();
      show(four(), { initialPage: 'plan' });
      expect(screen.queryByRole('group', { name: 'Plan progress' })).toBeNull();
    });

    it('shows waves, overlapping files, conflict groups and the critical path, and opens an item', () => {
      const scoped = (id: string, file: string) => item(id, { metadata: { files_scope: [file], files_scope_confidence: 'high' } });
      show(plan({
        items: [scoped('a', 'src/shared.ts'), scoped('b', 'src/shared.ts'), scoped('c', 'src/c.ts')],
        edges: [{ from: 'a', to: 'c', type: 'blocks' }],
      }), { initialPage: 'readiness', criticalPath: ['a', 'c'] });
      const rows = () => [...document.querySelectorAll('.readyrow')].map((row) => row.textContent);
      expect(rows()).toEqual(['a → c', 'wave 0ab', 'wave 1c', 'a + bfile overlap']);
      expect(screen.getByRole('row', { name: 'a / b src/shared.ts' })).toBeInTheDocument();
      fireEvent.click(within(document.querySelectorAll<HTMLElement>('.readyrow')[2]!).getByRole('button', { name: 'c' }));
      expect(document.querySelector('main h1')).toHaveTextContent('Title c');
    });

    describe('ownership and interfaces', () => {
      const START = 'start one job per event';
      const webhook = (handlerExpects: string) => plan({
        items: [
          item('handler', { metadata: { excludes: [START], interfaces: [{ name: 'webhook job key', expects: handlerExpects }] } }),
          item('queue', { metadata: { owns: [START], interfaces: [{ name: 'webhook job key', expects: 'event ID' }] } }),
          item('audit', { metadata: { reviews: [START] } }),
        ],
        metadata: { integrationChecks: [{ interface: 'webhook job key', owner: 'queue', check: 'Two deliveries of the same event start one job' }] },
      });
      const section = () => screen.getByRole('heading', { name: 'Ownership and interfaces' }).parentElement!;

      it('shows a conflict above the critical path, and opens an item of it', () => {
        show(webhook('delivery ID'), { initialPage: 'readiness', criticalPath: ['queue'] });
        expect([...document.querySelectorAll('main h2')].map((heading) => heading.textContent).slice(0, 2))
          .toEqual(['Ownership and interfaces', 'Critical path']);
        expect(within(section()).getAllByRole('row')[1]).toHaveTextContent(
          'handler / queueItems handler and queue disagree on "webhook job key": handler expects "delivery ID", queue expects "event ID".',
        );
        fireEvent.click(within(section()).getByRole('button', { name: 'queue' }));
        expect(document.querySelector('main h1')).toHaveTextContent('Title queue');
      });

      it('says when there is no conflict, and when no item states anything', () => {
        show(webhook('event ID'), { initialPage: 'readiness' });
        expect(section()).toHaveTextContent('No ownership or interface conflicts.');
        cleanup();
        show(plan({ items: [item('a')] }), { initialPage: 'readiness' });
        expect(section()).toHaveTextContent('No item states what it owns or shares.');
      });

      it('marks a warning, and names the plan for a problem of its own fields', () => {
        show(plan({ items: [item('a', { metadata: { interfaces: [{ name: 'key', expects: 'text' }] } })], metadata: { integrationChecks: ['x'] } }), { initialPage: 'readiness' });
        const rows = within(section()).getAllByRole('row').map((row) => row.textContent);
        expect(rows[1]).toMatch(/^PlanThe plan has an invalid metadata\.integrationChecks\[0\]/);
        expect(rows[2]).toMatch(/^aWarning: Only item a declares the interface "key"/);
      });

      it('drops the duplicate owner that is cancelled in the live status', () => {
        const doc = plan({ items: [item('handler', { metadata: { owns: [START] } }), item('queue', { metadata: { owns: [START] } })] });
        show(doc, { initialPage: 'readiness', statuses: {} });
        expect(section()).toHaveTextContent('Items handler and queue own');
        cleanup();
        show(doc, { initialPage: 'readiness', statuses: { queue: 'cancelled' } });
        expect(section()).toHaveTextContent('No ownership or interface conflicts.');
      });
    });

    it('needs neither edges nor IDs', () => {
      show(plan({ items: [{ title: 'First', status: 'pending' }, item('b')] }), { initialPage: 'readiness' });
      expect(document.querySelector('.readyrow')).toHaveTextContent('wave 0Item 1b');
      expect(page()).toContain('No conflict groups.');
      expect(page()).not.toContain('Critical path');
      click('Item 1');
      expect(document.querySelector('main h1')).toHaveTextContent('First');
    });
  });

  describe('the inspection policy', () => {
    const policy = () => screen.getByRole('combobox', { name: 'Inspection policy' });

    it('changes at once in a read-only plan, without a draft edit', () => {
      const onChange = vi.fn();
      const onDraft = vi.fn();
      show(plan(), { readOnly: true, onDraft, inspection: { value: 'auto', disabled: false, onChange } });
      expect(policy()).toBeEnabled();
      expect(policy()).toHaveValue('auto');
      fireEvent.change(policy(), { target: { value: 'never' } });
      expect(onChange).toHaveBeenCalledWith('never');
      expect(onDraft).not.toHaveBeenCalled();
    });

    it('says why it cannot change, and shows the policy once', () => {
      const doc = plan({}, { inspectionPolicy: 'deep' });
      show(doc, { readOnly: true, inspection: { value: 'deep', disabled: true, note: 'Discard your edits first', onChange: vi.fn() } });
      expect(policy()).toBeDisabled();
      expect(page()).toContain('Discard your edits first');
      expect(page().match(/Inspection policy/gi)).toHaveLength(1);
      cleanup();
      show(doc, { readOnly: true });
      expect(screen.queryByRole('combobox', { name: 'Inspection policy' })).toBeNull();
      expect(page()).toContain('Inspection Policy');
    });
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
    const long = 'an-id-with-twenty-characters';
    show(plan({ items: [item('short-id'), item(long)] }));
    click(/^Dependency map/);
    expect(box(long).querySelector('span')).toHaveTextContent(long);
    click('Left to right');
    const line = (id: string) => [...box(id).querySelectorAll('text')].at(-1)!.textContent;
    expect([line('short-id'), line(long)]).toEqual(['short-id', '']);
  });

  it('opens an item that has no id', () => {
    show(plan({ items: [item('a'), { title: 'Nameless', status: 'running' }] }));
    click(/^Dependency map/);
    expect(box('@1').textContent).toBe('Nameless ●');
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
    const props = { filename: 'plan.json', modeLabel: 'Test', readOnly: true, follow: true, place: { page: 'item' as const, path: second, zoom: 'fit' as const } };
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

describe('Expected behavior', () => {
  const quote = { type: 'request', quote: 'each new event' };
  const entries: Json[] = [
    { id: 'repeat', expected: 'A repeat starts no run', basis: 'explicit', source: quote, foundBy: 'planner', decision: { type: 'covered', item: 'intake', criterion: 'intake.ac1', added: true } },
    { id: 'late', expected: 'A late event starts no run', basis: 'explicit', source: { type: 'scenario', id: 'runs.late' }, foundBy: 'planner', decision: { type: 'excluded', reason: 'No events after closing' } },
    { id: 'distinct', expected: 'A different event starts a run', basis: 'inferred', source: quote, foundBy: 'critic' },
    { id: 'whole-item', expected: 'Events are stored', basis: 'explicit', source: quote, foundBy: 'planner', decision: { type: 'covered', item: 'intake' } },
  ];
  const withEntries = (expectedBehaviors: unknown = entries) => plan({
    metadata: { expectedBehaviors },
    items: [item('first'), item('intake', { items: [item('intake.ac1', { metadata: { kind: 'acceptance_criterion' } })] })],
  });
  const section = (text: string) => within(screen.getByText(text, { selector: 'h2 > span' }).closest('section')!);
  const heading = () => document.querySelector('main h1')!.textContent;

  it('shows the result, source, basis and owner, reason or "No owner" of each entry', () => {
    show(withEntries(), { readOnly: true });
    expect(screen.getByRole('button', { name: /^Expected behavior/ }).textContent).toContain('4 · 1 open');
    click(/^Expected behavior/);

    const repeat = section('A repeat starts no run');
    repeat.getByText(/Stated in the request · Found by the planner/);
    repeat.getByText('each new event', { selector: 'blockquote' });
    repeat.getByRole('button', { name: 'Title intake.ac1' });
    repeat.getByText('Criterion added for this');

    const late = section('A late event starts no run');
    late.getByText(/Protected scenario/);
    late.getByText('runs.late', { selector: 'p code' });
    late.getByText('Excluded', { selector: '.owner > span' });
    late.getByText('No events after closing', { selector: '.reason' });

    const distinct = section('A different event starts a run');
    distinct.getByText(/Inferred risk · Found by the critic/);
    distinct.getByText('No owner');
    expect(distinct.queryByRole('button')).toBeNull();
  });

  it.each([
    ['A repeat starts no run', 'Title intake.ac1'],
    ['Events are stored', 'Title intake'],
  ])('opens the owner of "%s"', (text, title) => {
    show(withEntries(), { readOnly: true });
    click(/^Expected behavior/);
    fireEvent.click(section(text).getByRole('button'));
    expect(heading()).toBe(title);
  });

  it('counts an owner that was cancelled live as none', () => {
    show(withEntries(), { readOnly: true, statuses: { intake: 'cancelled' } });
    expect(screen.getByRole('button', { name: /^Expected behavior/ }).textContent).toContain('4 · 3 open');
  });

  it('has no entry in a plan without the field, also when an address names the page', () => {
    show(plan({ items: [item('a')] }), { place: { page: 'behavior', path: ['plan', 'items', '0'], zoom: 'fit' } });
    expect(screen.queryByRole('button', { name: /^Expected behavior/ })).toBeNull();
    expect(heading()).toBe('Plan');
  });

  it('shows issue text as text and says when an entry cannot be read', () => {
    const hostile = '<img src=x onerror=alert(1)>';
    show(withEntries([{ ...entries[2], expected: hostile, source: { type: 'request', quote: hostile } }, { id: 'broken' }, 7]));
    click(/^Expected behavior/);
    expect(document.querySelector('main img')).toBeNull();
    expect(screen.getAllByText(hostile, { selector: 'h2 > span, blockquote' })).toHaveLength(2);
    screen.getByText(/^2 entries do not have the expected form/);
  });

  it('edits one entry with the pen', () => {
    show(withEntries());
    click(/^Expected behavior/);
    click('Edit expected behavior 3');
    fireEvent.change(screen.getByLabelText('Expected'), { target: { value: 'A second event starts a run' } });
    click('Apply changes');
    section('A second event starts a run');
  });
});
