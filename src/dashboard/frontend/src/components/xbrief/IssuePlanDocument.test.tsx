/** PAN-7198: an issue's plan in the viewer: parsing, the shared draft, and the inspection policy. */
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspacePlanFile } from '../CommandDeck/ZoneCOverviewTabs/queries';
import IssuePlanDocument from './IssuePlanDocument';
import { issueDraftKey, usePlanDrafts } from './planDrafts';

const source = (title: string, info: object = {}) => JSON.stringify({
  xBRIEFInfo: { version: '0.8', ...info },
  plan: { title: 'The plan', status: 'proposed', items: [{ id: 'a', title, status: 'pending' }] },
});
const planFile = (over: Partial<WorkspacePlanFile> = {}): WorkspacePlanFile => ({ source: source('Item A'), statuses: {}, criticalPath: [], ...over });
const key = issueDraftKey('PAN-1');

/** The viewer inside the frame's shadow root. */
function viewer(name: string) {
  const root = screen.getByLabelText(name).shadowRoot!.getElementById('app')!;
  return Object.assign(within(root), { root });
}

let client: QueryClient;
function show(props: Partial<Parameters<typeof IssuePlanDocument>[0]> = {}, extra: ReactNode = null) {
  const ui = (next: typeof props) => (
    <QueryClientProvider client={client}>
      <IssuePlanDocument issueId="PAN-1" plan={planFile()} mode="read" initialPage="plan" {...next} />
      {extra}
    </QueryClientProvider>
  );
  const view = render(ui(props));
  return { rerender: (next: typeof props) => view.rerender(ui(next)) };
}

function keepDraft(title: string, over: object = {}) {
  const base = JSON.parse(source('Item A'));
  const doc = JSON.parse(source(title));
  usePlanDrafts.getState().keep(key, { doc, base, text: source('Item A'), signature: '', ...over });
}

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
});
afterEach(() => {
  cleanup();
  usePlanDrafts.setState({ drafts: {} });
  vi.unstubAllGlobals();
});

describe('IssuePlanDocument', () => {
  it('reads the plan with its live statuses, without a control to edit, close or replace it', () => {
    show({ plan: planFile({ statuses: { a: 'in_progress' } }), initialPage: 'map' });
    const plan = viewer('PAN-1 plan');
    expect(plan.root).toHaveTextContent('Plan of PAN-1');
    expect(plan.root.querySelector('[data-node-id="a"]')).toHaveAttribute('data-status', 'in-progress');
    expect(plan.queryByRole('button', { name: /^(Edit|Open file|Close document)/ })).toBeNull();
  });

  it('follows a new text of the file on the page the user is on', () => {
    const { rerender } = show();
    fireEvent.click(viewer('PAN-1 plan').root.querySelector('nav .item')!);
    rerender({ plan: planFile({ source: source('Item A, revised') }) });
    expect(viewer('PAN-1 plan').root.querySelector('main h1')).toHaveTextContent('Item A, revised');
  });

  it('shows the text and the reason when the file is not a valid plan', () => {
    show({ plan: planFile({ source: '{"xBRIEFInfo":{"version":"0.8"}}' }) });
    expect(screen.getByRole('alert')).toHaveTextContent('isn’t a valid xBRIEF plan');
    expect(document.querySelector('pre')).toHaveTextContent('"xBRIEFInfo"');
  });

  it('keeps an edit as the draft of the issue, and the reader shows it', () => {
    show({ mode: 'edit', onClose: vi.fn() });
    const editor = viewer('PAN-1 xBRIEF editor');
    expect(editor.root).toHaveTextContent('Editing a copy · export to keep it');
    fireEvent.click(editor.root.querySelector('nav .item')!);
    fireEvent.click(editor.getByRole('button', { name: 'Edit item' }));
    fireEvent.change(editor.getByLabelText('Title'), { target: { value: 'Mine' } });
    fireEvent.click(editor.getByRole('button', { name: 'Apply changes' }));
    const draft = usePlanDrafts.getState().drafts[key]!;
    expect(draft).toMatchObject({ doc: { plan: { items: [{ title: 'Mine' }] } }, base: { plan: { items: [{ title: 'Item A' }] } }, text: source('Item A') });
    expect(editor.queryByRole('button', { name: 'Review & save' })).toBeNull();

    cleanup();
    show();
    expect(viewer('PAN-1 plan').root.querySelector('nav .item')).toHaveTextContent('Mine');
    act(() => usePlanDrafts.getState().drop(key));
    expect(viewer('PAN-1 plan').root.querySelector('nav .item')).toHaveTextContent('Item A');
  });

  it('shows the edits when the file is no longer a valid plan', () => {
    keepDraft('Mine');
    show({ plan: planFile({ source: '{' }) });
    expect(viewer('PAN-1 plan').root.querySelector('nav .item')).toHaveTextContent('Mine');
  });

  it('restores the edits of another opened file in the editor only', () => {
    keepDraft('Other', { copy: { name: 'other.json', base: JSON.parse(source('Other base')) } });
    show();
    expect(viewer('PAN-1 plan').root.querySelector('nav .item')).toHaveTextContent('Item A');
    cleanup();
    show({ mode: 'edit', onClose: vi.fn() });
    expect(viewer('PAN-1 xBRIEF editor').root).toHaveTextContent('Copy only · other.json');
    expect(viewer('PAN-1 xBRIEF editor').root.querySelector('nav .item')).toHaveTextContent('Other');
  });

  it('saves the inspection policy at once and reads every copy of the plan again', async () => {
    const save = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({}));
    vi.stubGlobal('fetch', save);
    const reads = { file: vi.fn(async () => 1), full: vi.fn(async () => 1), tasks: vi.fn(async () => 1) };
    function Readers() {
      useQuery({ queryKey: ['workspace-plan', 'PAN-1', 'file'], queryFn: reads.file });
      useQuery({ queryKey: ['workspace-plan', 'PAN-1'], queryFn: reads.full });
      useQuery({ queryKey: ['plan', 'PAN-1'], queryFn: reads.tasks });
      return null;
    }
    show({}, <Readers />);
    await waitFor(() => expect(reads.tasks).toHaveBeenCalledTimes(1));
    fireEvent.change(viewer('PAN-1 plan').getByRole('combobox', { name: 'Inspection policy' }), { target: { value: 'never' } });
    await waitFor(() => expect(Object.values(reads).map((read) => read.mock.calls.length)).toEqual([2, 2, 2]));
    expect(save).toHaveBeenCalledWith('/api/workspaces/PAN-1/plan/inspection-policy', expect.objectContaining({ method: 'PATCH', body: '{"inspectionPolicy":"never"}' }));
  });

  it('does not offer the policy for edits in progress or a plan that is not in a checkout, and says why', () => {
    keepDraft('Mine');
    show();
    const policy = () => viewer('PAN-1 plan').getByRole('combobox', { name: 'Inspection policy' });
    expect(policy()).toBeDisabled();
    expect(viewer('PAN-1 plan').root).toHaveTextContent('Discard or export your edits first.');
    act(() => usePlanDrafts.getState().drop(key));
    expect(policy()).toBeEnabled();
    cleanup();
    show({ plan: planFile({ readFrom: 'origin', source: source('Item A', { inspectionPolicy: 'deep' }) }) });
    expect(policy()).toBeDisabled();
    expect(policy()).toHaveValue('deep');
    expect(viewer('PAN-1 plan').root).toHaveTextContent('This plan is only on the main branch.');
    cleanup();
    show({ plan: planFile({ readFrom: 'branch' }) });
    expect(policy()).toBeDisabled();
    expect(viewer('PAN-1 plan').root).toHaveTextContent('This plan is only on the issue’s branch. Start the work to change it.');
  });
});
