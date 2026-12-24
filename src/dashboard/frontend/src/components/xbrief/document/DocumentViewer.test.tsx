import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import fixtureText from '../../../../../../../docs/design/mockups/xbrief/source/all.xbrief.json?raw';
import overdeckText from '../../../../../../../packages/xbrief/test/overdeck.xbrief.json?raw';
import { parse } from '../../../../../../../packages/xbrief/model.mjs';
import { DocumentViewer } from './DocumentViewer.jsx';
import { human } from './fields.js';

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
  for (const name of [/^Plan overview/, /^Decisions/, /^Dependency map/, /^Readiness/]) {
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
      const lines = boxes().map((box) => [...box.querySelectorAll('text')].at(-1)?.textContent);
      expect(lines).toEqual(['a · medium · 3 checks', 'b · docs · 1 check', 'claude-opus']);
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
