// PAN-7058: an xBRIEF file opened by absolute path.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { PanRpcError } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ readFileAtPath: vi.fn(), writeFileAtPath: vi.fn(), openInEditor: vi.fn(), usePreferredEditor: vi.fn() }));
vi.mock('../../lib/fileAtPath', () => mocks);
vi.mock('../../lib/openInEditor', () => mocks);
const toastMock = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn() }));
vi.mock('sonner', () => ({ toast: toastMock }));

vi.mock('../explorer/outside/OutsideFileNotice', () => ({
  OutsideFileNotice: (props: { path: string; onAllowed(state: unknown): void }) => (
    <button data-testid="outside-notice" data-path={props.path} onClick={() => props.onAllowed({})} />
  ),
}));

import { useXbriefFileStore } from '../../lib/xbriefFileStore';
import { decodePlace, decodeTarget } from './planWindow';
import { pathDraftKey, usePlanDrafts } from './planDrafts';
import { XBriefFileHost } from './XBriefFileHost';

// Load the lazy chunks up front, so the first test does not wait for them on a busy machine.
await import('./XBriefFile');

const path = '/home/me/a plan.json';
const planText = (title: string) =>
  JSON.stringify({ xBRIEFInfo: { version: '0.8' }, plan: { title, status: 'draft', items: [] } }, null, 2) + '\n';
const file = (over = {}) => ({ text: planText('Before'), mtimeMs: 10, writable: true, lang: 'json', totalLines: 1, ...over });
const open = (json?: boolean) => act(() => useXbriefFileStore.getState().open({ path, json }));

async function viewer() {
  const host = await screen.findByRole('dialog', { name: 'a plan.json xBRIEF viewer' });
  await waitFor(() => expect(host.shadowRoot?.querySelector('h1')).toBeTruthy());
  return within(host.shadowRoot as unknown as HTMLElement);
}

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.readFileAtPath.mockResolvedValue(file());
  mocks.usePreferredEditor.mockReturnValue({ id: 'cursor', label: 'Cursor' });
  toastMock.mockReset();
  toastMock.error.mockReset();
  usePlanDrafts.setState({ drafts: {} });
  useXbriefFileStore.getState().close();
  render(<XBriefFileHost />);
});
afterEach(cleanup);

describe('XBriefFile', () => {
  it('edits a writable plan and saves it at the version it was read', async () => {
    mocks.writeFileAtPath.mockResolvedValueOnce({ mtimeMs: 20 }).mockRejectedValueOnce(new PanRpcError({ message: 'x', code: 'WRITE_CONFLICT' }));
    open();
    const plan = await viewer();
    const save = async (title: string) => {
      fireEvent.click(plan.getByRole('button', { name: 'Edit plan details' }));
      fireEvent.change(plan.getByLabelText('Title'), { target: { value: title } });
      fireEvent.click(plan.getByRole('button', { name: 'Apply changes' }));
      fireEvent.click(plan.getByRole('button', { name: 'Review & save' }));
      await act(async () => { fireEvent.click(plan.getByRole('button', { name: 'Save to file' })); });
    };
    await save('After');
    expect(mocks.writeFileAtPath).toHaveBeenCalledWith(path, planText('After'), 10);
    await save('Again');
    expect(mocks.writeFileAtPath).toHaveBeenLastCalledWith(path, planText('Again'), 20);
    expect(plan.getByRole('alert')).toHaveTextContent('The file changed on disk. Export a copy to preserve your draft.');
  });

  it('keeps the edits when another plan takes its place, and still refuses a stale save', async () => {
    open();
    const plan = await viewer();
    fireEvent.click(plan.getByRole('button', { name: 'Edit plan details' }));
    fireEvent.change(plan.getByLabelText('Title'), { target: { value: 'Mine' } });
    fireEvent.click(plan.getByRole('button', { name: 'Apply changes' }));
    act(() => useXbriefFileStore.getState().open({ path: '/home/me/other.json' }));
    expect(toastMock).toHaveBeenCalledWith(`Your unsaved edits to ${path} are kept. Open it again to continue.`);
    await screen.findByRole('dialog', { name: 'other.json xBRIEF viewer' });

    // The file changed while the other plan was open.
    mocks.readFileAtPath.mockResolvedValue(file({ text: planText('Theirs'), mtimeMs: 99 }));
    mocks.writeFileAtPath.mockRejectedValue(new PanRpcError({ message: 'x', code: 'WRITE_CONFLICT' }));
    open();
    const again = await viewer();
    expect(again.getByRole('heading', { level: 1 })).toHaveTextContent('Mine');
    fireEvent.click(again.getByRole('button', { name: 'Review & save' }));
    await act(async () => { fireEvent.click(again.getByRole('button', { name: 'Save to file' })); });
    expect(mocks.writeFileAtPath).toHaveBeenCalledWith(path, planText('Mine'), 10);

    vi.stubGlobal('confirm', () => true);
    fireEvent.click(again.getByRole('button', { name: 'Close document' }));
    vi.unstubAllGlobals();
    expect(usePlanDrafts.getState().drafts).toEqual({});
  });

  it('keeps edits made while an earlier save is still running, and can save them', async () => {
    let resolveWrite: (value: { mtimeMs: number }) => void = () => {};
    mocks.writeFileAtPath
      .mockReturnValueOnce(new Promise<{ mtimeMs: number }>((resolve) => { resolveWrite = resolve; }))
      .mockResolvedValueOnce({ mtimeMs: 30 });
    open();
    let plan = await viewer();
    fireEvent.click(plan.getByRole('button', { name: 'Edit plan details' }));
    fireEvent.change(plan.getByLabelText('Title'), { target: { value: 'First' } });
    fireEvent.click(plan.getByRole('button', { name: 'Apply changes' }));
    fireEvent.click(plan.getByRole('button', { name: 'Review & save' }));
    await act(async () => { fireEvent.click(plan.getByRole('button', { name: 'Save to file' })); });
    expect(mocks.writeFileAtPath).toHaveBeenCalledWith(path, planText('First'), 10);

    act(() => useXbriefFileStore.getState().open({ path: '/home/me/other.json' }));
    await screen.findByRole('dialog', { name: 'other.json xBRIEF viewer' });
    open();
    plan = await viewer();
    expect(plan.getByRole('heading', { level: 1 })).toHaveTextContent('First');
    fireEvent.click(plan.getByRole('button', { name: 'Edit plan details' }));
    fireEvent.change(plan.getByLabelText('Title'), { target: { value: 'Second' } });
    fireEvent.click(plan.getByRole('button', { name: 'Apply changes' }));

    await act(async () => { resolveWrite({ mtimeMs: 20 }); });
    expect(plan.getByRole('heading', { level: 1 })).toHaveTextContent('Second');
    expect(usePlanDrafts.getState().drafts[pathDraftKey(path)]?.signature).toBe('20');

    fireEvent.click(plan.getByRole('button', { name: 'Review & save' }));
    await act(async () => { fireEvent.click(plan.getByRole('button', { name: 'Save to file' })); });
    expect(mocks.writeFileAtPath).toHaveBeenLastCalledWith(path, planText('Second'), 20);
    expect(usePlanDrafts.getState().drafts).toEqual({});
  });

  /** A fake server that refuses a write whose expected mtime does not match the disk it tracks. */
  function statefulWriteFile(initialMtime: number, initialText: string) {
    let mtime = initialMtime;
    let text = initialText;
    let firstCall = true;
    let resolveFirst: (value: { mtimeMs: number }) => void = () => {};
    mocks.writeFileAtPath.mockImplementation((_path: string, nextText: string, expectedMtimeMs: number) => {
      if (firstCall) {
        firstCall = false;
        return new Promise<{ mtimeMs: number }>((resolve) => {
          resolveFirst = () => {
            mtime += 10;
            text = nextText;
            resolve({ mtimeMs: mtime });
          };
        });
      }
      if (expectedMtimeMs !== mtime) return Promise.reject(new PanRpcError({ message: 'x', code: 'WRITE_CONFLICT' }));
      mtime += 10;
      text = nextText;
      return Promise.resolve({ mtimeMs: mtime });
    });
    return { finishFirst: () => resolveFirst(), diskText: () => text };
  }

  it('advances a kept draft to the saved plan, so Reset draft and a later save see it, not the plan before it', async () => {
    const disk = statefulWriteFile(10, planText('Before'));
    open();
    let plan = await viewer();
    await retitle(plan, 'First');
    fireEvent.click(plan.getByRole('button', { name: 'Review & save' }));
    await act(async () => { fireEvent.click(plan.getByRole('button', { name: 'Save to file' })); });

    act(() => useXbriefFileStore.getState().open({ path: '/home/me/other.json' }));
    await screen.findByRole('dialog', { name: 'other.json xBRIEF viewer' });
    open();
    plan = await viewer();
    await retitle(plan, 'Second');
    await act(async () => { disk.finishFirst(); });
    expect(plan.getByRole('heading', { level: 1 })).toHaveTextContent('Second');

    act(() => useXbriefFileStore.getState().open({ path: '/home/me/other.json' }));
    await screen.findByRole('dialog', { name: 'other.json xBRIEF viewer' });
    open();
    plan = await viewer();
    expect(plan.getByRole('heading', { level: 1 })).toHaveTextContent('Second');
    fireEvent.click(plan.getByRole('button', { name: 'Review & save' }));
    await act(async () => { fireEvent.click(plan.getByRole('button', { name: 'Reset draft' })); });
    expect(plan.getByRole('heading', { level: 1 })).toHaveTextContent('First');

    await retitle(plan, 'Third');
    fireEvent.click(plan.getByRole('button', { name: 'Review & save' }));
    await act(async () => { fireEvent.click(plan.getByRole('button', { name: 'Save to file' })); });
    expect(mocks.writeFileAtPath).toHaveBeenLastCalledWith(path, planText('Third'), 20);
    expect(disk.diskText()).toBe(planText('Third'));
    expect(usePlanDrafts.getState().drafts).toEqual({});
  });

  it('refuses a save started after a reset once an earlier save on the same file lands', async () => {
    const disk = statefulWriteFile(10, planText('Before'));
    open();
    let plan = await viewer();
    await retitle(plan, 'First');
    fireEvent.click(plan.getByRole('button', { name: 'Review & save' }));
    await act(async () => { fireEvent.click(plan.getByRole('button', { name: 'Save to file' })); });

    act(() => useXbriefFileStore.getState().open({ path: '/home/me/other.json' }));
    await screen.findByRole('dialog', { name: 'other.json xBRIEF viewer' });
    open();
    plan = await viewer();
    fireEvent.click(plan.getByRole('button', { name: 'Review & save' }));
    await act(async () => { fireEvent.click(plan.getByRole('button', { name: 'Reset draft' })); });
    await retitle(plan, 'Second');

    await act(async () => { disk.finishFirst(); });
    expect(disk.diskText()).toBe(planText('First'));

    fireEvent.click(plan.getByRole('button', { name: 'Review & save' }));
    await act(async () => { fireEvent.click(plan.getByRole('button', { name: 'Save to file' })); });
    expect(plan.getByRole('alert')).toHaveTextContent('The file changed on disk. Export a copy to preserve your draft.');
    expect(disk.diskText()).toBe(planText('First'));
  });

  async function retitle(plan: Awaited<ReturnType<typeof viewer>>, title: string) {
    fireEvent.click(plan.getByRole('button', { name: 'Edit plan details' }));
    fireEvent.change(plan.getByLabelText('Title'), { target: { value: title } });
    fireEvent.click(plan.getByRole('button', { name: 'Apply changes' }));
  }
  const openAnother = async () => {
    act(() => useXbriefFileStore.getState().open({ path: '/home/me/other.json' }));
    await screen.findByRole('dialog', { name: 'other.json xBRIEF viewer' });
  };

  it('never offers to save an edited copy of another file over the plan', async () => {
    open();
    let plan = await viewer();
    const input = screen.getByRole('dialog').shadowRoot!.querySelector<HTMLInputElement>('input[type=file]')!;
    await act(async () => { fireEvent.change(input, { target: { files: [new File([planText('Copy')], 'copy.xbrief.json')] } }); });
    await waitFor(() => expect(plan.getByText('Copy only · copy.xbrief.json')).toBeTruthy());
    await retitle(plan, 'Copy edited');
    await openAnother();
    open();
    plan = await viewer();
    expect(plan.getByText('Copy only · copy.xbrief.json')).toBeTruthy();
    expect(plan.getByRole('heading', { level: 1 })).toHaveTextContent('Copy edited');
    expect(plan.queryByRole('button', { name: 'Review & save' })).toBeNull();
    expect(mocks.writeFileAtPath).not.toHaveBeenCalled();
  });

  it.each([
    ['is gone', () => mocks.readFileAtPath.mockRejectedValue(new PanRpcError({ message: 'x', code: 'FILE_NOT_FOUND' })), 'This file no longer exists.'],
    ['is no longer a plan', () => mocks.readFileAtPath.mockResolvedValue(file({ text: '{' })), 'The file on disk is no longer a valid plan.'],
  ])('shows kept edits when the file %s', async (_label, breakFile, message) => {
    open();
    await retitle(await viewer(), 'Mine');
    await openAnother();
    breakFile();
    open();
    const plan = await viewer();
    expect(plan.getByRole('alert')).toHaveTextContent(`${message} Your unsaved edits are here. Export a copy to keep them.`);
    expect(plan.getByRole('heading', { level: 1 })).toHaveTextContent('Mine');
    expect(plan.queryByRole('button', { name: 'Review & save' })).toBeNull();
    vi.stubGlobal('confirm', () => true);
    fireEvent.click(plan.getByRole('button', { name: 'Close document' }));
    vi.unstubAllGlobals();
    expect(usePlanDrafts.getState().drafts).toEqual({});
  });

  it('opens its own window at the same place and closes the overlay', async () => {
    const openWindow = vi.spyOn(window, 'open').mockReturnValue({} as Window);
    open();
    fireEvent.click((await viewer()).getByRole('button', { name: 'Open in its own window' }));
    const { searchParams } = new URL(String(openWindow.mock.calls[0]![0]), 'http://localhost');
    expect(decodeTarget(searchParams.get('plan'))).toEqual({ file: path });
    expect(decodePlace(searchParams.get('place'))?.page).toBe('plan');
    expect(useXbriefFileStore.getState().target).toBeNull();
    openWindow.mockRestore();
  });

  it('keeps the overlay when the browser blocks the window', async () => {
    const openWindow = vi.spyOn(window, 'open').mockReturnValue(null);
    open();
    const plan = await viewer();
    fireEvent.click(plan.getByRole('button', { name: 'Open in its own window' }));
    expect(toastMock.error).toHaveBeenCalledWith(expect.stringContaining('blocked'));
    expect(plan.getByRole('heading', { level: 1 })).toHaveTextContent('Before');
    expect(useXbriefFileStore.getState().target).not.toBeNull();
    openWindow.mockRestore();
  });

  it('opens no window over unsaved edits, and keeps them', async () => {
    const openWindow = vi.spyOn(window, 'open').mockReturnValue({} as Window);
    open();
    const plan = await viewer();
    fireEvent.click(plan.getByRole('button', { name: 'Edit plan details' }));
    fireEvent.change(plan.getByLabelText('Title'), { target: { value: 'Mine' } });
    fireEvent.click(plan.getByRole('button', { name: 'Apply changes' }));
    fireEvent.click(plan.getByRole('button', { name: 'Open in its own window' }));
    expect(openWindow).not.toHaveBeenCalled();
    expect(toastMock.error).toHaveBeenCalledWith('Save a plan.json before opening it in a new window.');
    expect(plan.getByRole('heading', { level: 1 })).toHaveTextContent('Mine');
    openWindow.mockRestore();
  });

  it('opens a plan outside the write roots read-only, and closes', async () => {
    mocks.readFileAtPath.mockResolvedValue(file({ writable: false }));
    open();
    const plan = await viewer();
    expect(plan.getByText('Read only, outside of your projects · a plan.json')).toBeTruthy();
    expect(plan.queryAllByRole('button', { name: /^Edit/ })).toHaveLength(0);
    fireEvent.click(plan.getByRole('button', { name: 'Close document' }));
    expect(useXbriefFileStore.getState().target).toBeNull();
  });

  it('shows an invalid document as JSON with the reason and an editor button', async () => {
    mocks.readFileAtPath.mockResolvedValue(file({ text: '{"xBRIEFInfo":{"version":"0.8"},"plan":{}}' }));
    open();
    expect(await screen.findByRole('alert')).toHaveTextContent('Shown as JSON because this isn’t a valid xBRIEF plan: plan.title is required');
    expect(screen.getByText(/"plan":\{\}/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open in Cursor' }));
    expect(mocks.openInEditor).toHaveBeenCalledWith(path, 'cursor');
  });

  it('shows a valid plan as JSON when asked to, and no editor button without an editor', async () => {
    mocks.usePreferredEditor.mockReturnValue(null);
    open(true);
    expect(await screen.findByText(/"title": "Before"/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Open in/ })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('asks for a plan outside of the projects, and shows it read only after the yes (PAN-7858)', async () => {
    mocks.readFileAtPath
      .mockRejectedValueOnce(new PanRpcError({ message: 'outside', code: 'PATH_NOT_ALLOWED' }))
      .mockResolvedValue(file({ writable: false }));
    open();
    const notice = await screen.findByTestId('outside-notice');
    expect(notice).toHaveAttribute('data-path', path);
    // The notice has the editor button (PAN-7869).
    expect(screen.queryByRole('button', { name: /^Open in/ })).toBeNull();
    fireEvent.click(notice);
    const plan = await viewer();
    expect(plan.getByRole('heading', { level: 1 })).toHaveTextContent('Before');
    expect(plan.queryAllByRole('button', { name: /^Edit/ })).toHaveLength(0);
  });
});
