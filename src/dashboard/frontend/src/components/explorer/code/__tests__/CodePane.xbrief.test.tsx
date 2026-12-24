// PAN-7058: an xBRIEF plan in a code pane opens in the plan viewer.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { PanRpcError, type ExplorerReadFileResult } from '@overdeck/contracts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkspacePane } from '../../../../lib/panesStore'

const toastMock = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }))
vi.mock('sonner', () => ({ toast: toastMock }))
const mocks = vi.hoisted(() => ({ readFile: vi.fn(), writeFile: vi.fn(), beginEdit: vi.fn(), ensureEditRoot: vi.fn() }))

vi.mock('../../rootForConversation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../rootForConversation')>()),
  useRootLabel: (rootId: string | null) => rootId,
}))
vi.mock('../../explorer-rpc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../explorer-rpc')>()),
  subscribeWatchStream: () => () => {},
  readFile: mocks.readFile,
  writeFile: mocks.writeFile,
  beginEdit: mocks.beginEdit,
}))
vi.mock('../../edit/edit-workspace-switch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../edit/edit-workspace-switch')>()),
  ensureEditRoot: mocks.ensureEditRoot,
}))
vi.mock('../../edit/EditorBar', () => ({ EditorBar: () => null }))
vi.mock('../MonacoCodeEditor', () => ({
  MonacoCodeEditor: (props: { value: string }) => <textarea data-testid="monaco" value={props.value} readOnly />,
}))

// Load the lazy chunks up front, so the first test does not wait for them on a busy machine.
await import('../../../xbrief/PlanPane')
const { CodePane } = await import('../CodePane')
const { draftKey, useCodeDrafts } = await import('../code-drafts')
const { usePlanDrafts } = await import('../../../xbrief/planDrafts')
const { paneHasUnsavedText } = await import('../../../Stage/paneWindows/openPaneWindow')
const { CodeTabDirtyDot } = await import('../CodeTabDirtyDot')

const planText = (title: string) =>
  JSON.stringify({ xBRIEFInfo: { version: '0.8' }, plan: { title, status: 'draft', items: [], 'x-team/keep': [null, 0] } }, null, 2) + '\n'
const read = (text: string, over: Partial<ExplorerReadFileResult> = {}): ExplorerReadFileResult => ({
  kind: 'text', text, size: text.length, mtimeMs: 1, signature: `sig:${text.length}`, lang: 'json', writable: true, ...over,
})
const paneFor = (over: Partial<WorkspacePane> = {}) =>
  ({ paneId: 'p1', paneType: 'code', label: 'a', createdAt: 0, explorerRootId: 'issue:PAN-1', explorerPath: 'plans/a b.xbrief.json', ...over }) as WorkspacePane
const show = (over: Partial<WorkspacePane> = {}) => render(<CodePane pane={paneFor(over)} ctx={{ workspaceId: 'PAN-1', openPane: () => {} }} />)

/** The viewer's shadow root, once the plan is on screen. */
async function viewer() {
  const host = await screen.findByRole('region', { name: /xBRIEF viewer/ })
  await waitFor(() => expect(host.shadowRoot?.querySelector('h1')).toBeTruthy())
  return within(host.shadowRoot as unknown as HTMLElement)
}
async function retitle(title: string) {
  const plan = await viewer()
  fireEvent.click(plan.getByRole('button', { name: 'Edit plan details' }))
  fireEvent.change(plan.getByLabelText('Title'), { target: { value: title } })
  fireEvent.click(plan.getByRole('button', { name: 'Apply changes' }))
  return plan
}
async function saveIn(plan: Awaited<ReturnType<typeof viewer>>) {
  fireEvent.click(plan.getByRole('button', { name: 'Review & save' }))
  await act(async () => { fireEvent.click(plan.getByRole('button', { name: 'Save to file' })) })
}

beforeEach(() => {
  useCodeDrafts.setState({ drafts: {} })
  usePlanDrafts.setState({ drafts: {} })
  for (const mock of Object.values(mocks)) mock.mockReset()
  mocks.readFile.mockResolvedValue(read(planText('Before')))
})
afterEach(cleanup)

describe('the window button of a plan tab (PAN-7200)', () => {
  let openSpy: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    toastMock.error.mockReset()
    openSpy = vi.spyOn(window, 'open').mockReturnValue({} as Window)
  })
  afterEach(() => openSpy.mockRestore())
  const windowButton = { name: 'Open in its own window' }

  it('opens the tab in its window at the viewer’s place', async () => {
    show()
    const plan = await viewer()
    fireEvent.click(plan.getAllByRole('button', { name: /^Dependency map/ })[0]!)
    fireEvent.click(plan.getByRole('button', windowButton))
    const { pathname, searchParams } = new URL(String(openSpy.mock.calls[0]![0]), 'http://localhost')
    expect(pathname).toBe('/popout/pane')
    expect([searchParams.get('deck'), searchParams.get('pane')]).toEqual(['PAN-1', 'p1'])
    expect(JSON.parse(searchParams.get('place')!)).toMatchObject({ page: 'map', zoom: 'fit' })
  })

  it('opens nothing over unsaved edits', async () => {
    show()
    const plan = await retitle('Mine')
    fireEvent.click(plan.getByRole('button', windowButton))
    expect(openSpy).not.toHaveBeenCalled()
    expect(toastMock.error).toHaveBeenCalledWith('Save a before opening it in a new window.')
    expect(plan.getByRole('heading', { level: 1 })).toHaveTextContent('Mine')
  })

  it('is absent in the tab’s own window', async () => {
    render(<CodePane pane={paneFor()} ctx={{ workspaceId: 'popout:p1', openPane: () => {} }} />)
    expect((await viewer()).queryByRole('button', windowButton)).toBeNull()
  })
})

describe('CodePane with an xBRIEF plan', () => {
  it('shows the plan by default and its JSON on request', async () => {
    show()
    const plan = await viewer()
    expect(plan.getByRole('heading', { level: 1 })).toHaveTextContent('Before')
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['File', 'Changes', 'JSON', 'Plan'])
    fireEvent.click(screen.getByRole('tab', { name: 'JSON' }))
    expect(await screen.findByTestId('monaco')).toHaveValue(planText('Before'))
  })

  it('recognizes a plan by its content and leaves other JSON alone', async () => {
    show({ explorerPath: 'plan.json' })
    await viewer()
    cleanup()
    mocks.readFile.mockResolvedValue(read('{"name":"x"}'))
    show({ explorerPath: 'package.json' })
    expect(await screen.findByTestId('monaco')).toHaveValue('{"name":"x"}')
    expect(screen.queryByTestId('code-pane-invalid-plan')).toBeNull()
  })

  it('shows an invalid document as JSON with the reason', async () => {
    mocks.readFile.mockResolvedValue(read('{"version":"1"}'))
    show()
    expect(await screen.findByTestId('monaco')).toHaveValue('{"version":"1"}')
    expect(screen.getByTestId('code-pane-invalid-plan')).toHaveTextContent('isn’t a valid xBRIEF plan: This file has no xBRIEFInfo header')
    expect(screen.queryByRole('tab', { name: 'Plan' })).toBeNull()
  })

  it('is read-only when the file is', async () => {
    mocks.readFile.mockResolvedValue(read(planText('Before'), { writable: false }))
    show({ explorerRootId: 'target:demo:abc' })
    const plan = await viewer()
    expect(plan.getByText(/^Read only/)).toBeTruthy()
    expect(plan.queryAllByRole('button', { name: /^Edit/ })).toHaveLength(0)
  })

  it('writes only on Save to file, against the text it loaded, and keeps unknown fields', async () => {
    mocks.writeFile.mockResolvedValue({ signature: 'sig:new', mtimeMs: 2 })
    show()
    const plan = await retitle('After')
    expect(paneHasUnsavedText(paneFor())).toBe(true)
    render(<CodeTabDirtyDot rootId="issue:PAN-1" path="plans/a b.xbrief.json" />)
    expect(screen.getByLabelText('Unsaved changes')).toBeInTheDocument()
    expect(mocks.writeFile).not.toHaveBeenCalled()
    await saveIn(plan)
    expect(mocks.writeFile).toHaveBeenCalledTimes(1)
    expect(mocks.writeFile).toHaveBeenCalledWith({
      rootId: 'issue:PAN-1', path: 'plans/a b.xbrief.json', text: planText('After'), expectedSignature: read(planText('Before')).signature, allowMissing: false,
    })
    const key = draftKey('issue:PAN-1', 'plans/a b.xbrief.json')
    expect(useCodeDrafts.getState().drafts[key]).toEqual({ text: planText('After'), baseText: planText('After'), baseSignature: 'sig:new' })
    expect(paneHasUnsavedText(paneFor())).toBe(false)
    expect(screen.queryByLabelText('Unsaved changes')).toBeNull()
    // A second save builds on the first.
    await saveIn(await retitle('Again'))
    expect(mocks.writeFile).toHaveBeenLastCalledWith(expect.objectContaining({ text: planText('Again'), expectedSignature: 'sig:new' }))
  })

  it('never overwrites a file that changed, and keeps the draft through a remount', async () => {
    mocks.writeFile.mockRejectedValue(new PanRpcError({ message: 'changed', code: 'DISK_CONFLICT' }))
    const { unmount } = show()
    const plan = await retitle('Mine')
    // The watcher reloads the clean JSON draft while the plan has unsaved edits.
    const key = draftKey('issue:PAN-1', 'plans/a b.xbrief.json')
    act(() => useCodeDrafts.getState().reset(key, planText('Theirs, longer'), 'sig:theirs'))
    await saveIn(plan)
    expect(mocks.writeFile).toHaveBeenCalledWith(expect.objectContaining({ expectedSignature: read(planText('Before')).signature }))
    expect(await plan.findByRole('alert')).toHaveTextContent('The file changed on disk. Export a copy to preserve your draft.')

    unmount()
    mocks.readFile.mockResolvedValue(read(planText('Theirs, longer'), { signature: 'sig:theirs' }))
    show()
    const again = await viewer()
    expect(again.getByRole('heading', { level: 1 })).toHaveTextContent('Mine')
    fireEvent.click(again.getByRole('button', { name: 'Review & save' }))
    fireEvent.click(again.getByRole('button', { name: 'Reset draft' }))
    await waitFor(async () => expect((await viewer()).getByRole('heading', { level: 1 })).toHaveTextContent('Theirs, longer'))
  })

  it('keeps an edited copy of another file apart from the plan it was opened over', async () => {
    show()
    let plan = await viewer()
    const input = document.querySelector('[role=region]')!.shadowRoot!.querySelector<HTMLInputElement>('input[type=file]')!
    await act(async () => { fireEvent.change(input, { target: { files: [new File([planText('Other')], 'other.xbrief.json')] } }) })
    await waitFor(() => expect(plan.getByText('Copy only · other.xbrief.json')).toBeTruthy())
    plan = await retitle('Other edited')

    // Remount the viewer: the copy returns as a copy, with nothing that saves it over the plan.
    fireEvent.click(screen.getByRole('tab', { name: 'JSON' }))
    expect(await screen.findByTestId('monaco')).toHaveValue(planText('Before'))
    fireEvent.click(screen.getByRole('tab', { name: 'Plan' }))
    plan = await viewer()
    expect(plan.getByText('Copy only · other.xbrief.json')).toBeTruthy()
    expect(plan.getByRole('heading', { level: 1 })).toHaveTextContent('Other edited')
    expect(plan.queryByRole('button', { name: 'Review & save' })).toBeNull()
    fireEvent.click(plan.getByRole('button', { name: 'Review edits' }))
    // The diff is against the copy, not against the plan.
    expect(plan.getByText('− Other')).toBeTruthy()
    expect(plan.queryByRole('button', { name: 'Save to file' })).toBeNull()
    fireEvent.click(plan.getByRole('button', { name: 'Reset draft' }))
    expect(plan.getByRole('heading', { level: 1 })).toHaveTextContent('Other')
    expect(usePlanDrafts.getState().drafts).toEqual({})
    expect(mocks.writeFile).not.toHaveBeenCalled()
  })

  it('keeps unsaved edits in view when the file on disk stops being a plan', async () => {
    show()
    await retitle('Mine')
    act(() => useCodeDrafts.getState().reset(draftKey('issue:PAN-1', 'plans/a b.xbrief.json'), '{', 'sig:broken'))
    expect(await screen.findByText(/The file on disk is no longer a valid plan/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: 'JSON' }))
    expect(await screen.findByTestId('monaco')).toHaveValue('{')
    fireEvent.click(screen.getByRole('tab', { name: 'Plan' }))
    expect((await viewer()).getByRole('heading', { level: 1 })).toHaveTextContent('Mine')
  })

  it('follows a change on disk when nothing is edited', async () => {
    show()
    await viewer()
    act(() => useCodeDrafts.getState().reset(draftKey('issue:PAN-1', 'plans/a b.xbrief.json'), planText('Newer'), 'sig:newer'))
    await waitFor(async () => expect((await viewer()).getByRole('heading', { level: 1 })).toHaveTextContent('Newer'))
  })

  it('writes a plan of the primary checkout to an edit workspace, then moves the tab there', async () => {
    mocks.readFile.mockResolvedValue(read(planText('Before'), { writable: false }))
    mocks.beginEdit.mockResolvedValue({ rootId: 'workspace:edit', name: 'edit' })
    mocks.writeFile.mockResolvedValue({ signature: 'sig:new', mtimeMs: 2 })
    mocks.ensureEditRoot.mockResolvedValue('workspace:edit')
    show({ explorerRootId: 'project:demo' })
    await saveIn(await retitle('After'))
    await waitFor(() => expect(mocks.ensureEditRoot).toHaveBeenCalledWith('project:demo'))
    expect(mocks.beginEdit).toHaveBeenCalledWith('demo', false)
    // allowMissing: the plan may not be on origin yet, where the workspace starts from.
    expect(mocks.writeFile).toHaveBeenCalledWith({
      rootId: 'workspace:edit', path: 'plans/a b.xbrief.json', text: planText('After'),
      expectedSignature: read(planText('Before')).signature, allowMissing: true,
    })
    expect(mocks.writeFile.mock.invocationCallOrder[0]!).toBeLessThan(mocks.ensureEditRoot.mock.invocationCallOrder[0]!)
    expect(paneHasUnsavedText(paneFor({ explorerRootId: 'project:demo' }))).toBe(false)
  })

  it('keeps the tab and the draft when the edit workspace has another version', async () => {
    mocks.beginEdit.mockResolvedValue({ rootId: 'workspace:edit', name: 'edit' })
    mocks.writeFile.mockRejectedValue(new PanRpcError({ message: 'changed', code: 'DISK_CONFLICT' }))
    show({ explorerRootId: 'project:demo' })
    const plan = await retitle('Mine')
    await saveIn(plan)
    expect(await plan.findByRole('alert')).toHaveTextContent('The edit workspace has a different version of this file.')
    expect(mocks.ensureEditRoot).not.toHaveBeenCalled()
    expect(paneHasUnsavedText(paneFor({ explorerRootId: 'project:demo' }))).toBe(true)
  })
})
