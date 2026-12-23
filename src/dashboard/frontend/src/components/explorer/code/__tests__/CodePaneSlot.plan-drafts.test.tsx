// PAN-7058: unsaved plan edits follow their tab when a project's tabs move to an
// edit workspace. Real panes, stores and switchRoot; only the server is faked.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { PanRpcError } from '@overdeck/contracts'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  files: {} as Record<string, string>,
  writes: [] as string[],
  goneRoots: new Set<string>(),
  beginEdits: [] as Array<() => { rootId: string; name: string } | Promise<{ rootId: string; name: string }>>,
  beforeWrite: null as Promise<void> | null,
}))

vi.mock('../../rootForConversation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../rootForConversation')>()),
  useRootLabel: (rootId: string | null) => rootId,
}))
vi.mock('../../explorer-rpc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../explorer-rpc')>()),
  subscribeWatchStream: () => () => {},
  beginEdit: async () => (mocks.beginEdits.shift() ?? (() => ({ rootId: 'workspace:w1', name: 'edit-1' })))(),
  readFile: async (rootId: string, path: string) => {
    if (mocks.goneRoots.has(rootId)) throw new PanRpcError({ message: 'gone', code: 'ROOT_NOT_FOUND' })
    const text = mocks.files[`${rootId}/${path}`]
    if (text === undefined) throw new PanRpcError({ message: 'missing', code: 'NOT_FOUND' })
    return { kind: 'text', text, size: text.length, mtimeMs: 1, signature: text, lang: 'json', writable: !rootId.startsWith('project:') }
  },
  writeFile: async (input: { rootId: string; path: string; text: string; expectedSignature: string; allowMissing: boolean }) => {
    await mocks.beforeWrite
    const key = `${input.rootId}/${input.path}`
    const disk = mocks.files[key]
    if (disk === undefined ? !input.allowMissing : disk !== input.expectedSignature) throw new PanRpcError({ message: 'changed', code: 'DISK_CONFLICT' })
    mocks.files[key] = input.text
    mocks.writes.push(key)
    return { signature: input.text, mtimeMs: 2 }
  },
}))
vi.mock('../../edit/EditorBar', () => ({ EditorBar: () => null }))
vi.mock('../MonacoCodeEditor', () => ({ MonacoCodeEditor: (props: { value: string }) => <textarea value={props.value} readOnly /> }))

// Load the lazy chunks up front, so the first test does not wait for them on a busy machine.
await import('../CodePane')
await import('../../../xbrief/PlanPane')
const { CodePaneSlot } = await import('../CodePaneSlot')
const { useCodeDrafts } = await import('../code-drafts')
const { usePlanDrafts } = await import('../../../xbrief/planDrafts')
const { useEditWorkspaceStore } = await import('../../edit/edit-workspace-store')
const { selectPanesForWorkspace, usePanesStore } = await import('../../../../lib/panesStore')

const DECK = 'demo'
const planText = (title: string) =>
  JSON.stringify({ xBRIEFInfo: { version: '0.8' }, plan: { title, status: 'draft', items: [] } }, null, 2) + '\n'

function Deck() {
  const panes = usePanesStore(selectPanesForWorkspace(DECK)).filter((pane) => pane.paneType === 'code')
  return panes.map((pane) => (
    <section key={pane.paneId} aria-label={pane.label}>
      <CodePaneSlot pane={pane} ctx={{ workspaceId: DECK, openPane: () => {} }} />
    </section>
  ))
}
async function viewer(name: string) {
  const host = await within(screen.getByRole('region', { name })).findByRole('region', { name: /xBRIEF viewer/ })
  await waitFor(() => expect(host.shadowRoot?.querySelector('h1')).toBeTruthy())
  return within(host.shadowRoot as unknown as HTMLElement)
}
async function retitle(name: string, title: string) {
  const plan = await viewer(name)
  fireEvent.click(plan.getByRole('button', { name: 'Edit plan details' }))
  fireEvent.change(plan.getByLabelText('Title'), { target: { value: title } })
  fireEvent.click(plan.getByRole('button', { name: 'Apply changes' }))
}
async function save(name: string) {
  const plan = await viewer(name)
  fireEvent.click(plan.getByRole('button', { name: 'Review & save' }))
  await act(async () => { fireEvent.click(plan.getByRole('button', { name: 'Save to file' })) })
}
const heading = async (name: string) => (await viewer(name)).getByRole('heading', { level: 1 }).textContent

beforeEach(() => {
  localStorage.clear()
  mocks.files = { 'project:demo/a.xbrief.json': planText('A'), 'project:demo/b.xbrief.json': planText('B') }
  mocks.writes = []
  mocks.goneRoots.clear()
  mocks.beginEdits = []
  mocks.beforeWrite = null
  useCodeDrafts.setState({ drafts: {} })
  usePlanDrafts.setState({ drafts: {} })
  useEditWorkspaceStore.setState({ creating: {}, active: {}, pending: {} })
  usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} })
  usePanesStore.getState().ensureHome(DECK)
  for (const path of ['a.xbrief.json', 'b.xbrief.json'])
    usePanesStore.getState().addPane(DECK, { paneType: 'code', label: path, explorerRootId: 'project:demo', explorerPath: path })
})
afterEach(cleanup)

it('saving one plan keeps the unsaved edits of the other', async () => {
  Object.assign(mocks.files, { 'workspace:w1/a.xbrief.json': planText('A'), 'workspace:w1/b.xbrief.json': planText('B') })
  render(<Deck />)
  await retitle('b.xbrief.json', 'Unsaved B')
  await retitle('a.xbrief.json', 'Saved A')
  await save('a.xbrief.json')

  await waitFor(() => expect(Object.keys(usePlanDrafts.getState().drafts)).toEqual(['workspace:w1\u0000b.xbrief.json']))
  await waitFor(async () => expect(await heading('b.xbrief.json')).toBe('Unsaved B'))
  await waitFor(async () => expect(await heading('a.xbrief.json')).toBe('Saved A'))
  expect(mocks.writes).toEqual(['workspace:w1/a.xbrief.json'])

  await save('b.xbrief.json')
  expect(mocks.writes).toEqual(['workspace:w1/a.xbrief.json', 'workspace:w1/b.xbrief.json'])
  expect(mocks.files['project:demo/b.xbrief.json']).toBe(planText('B'))
})

it('keeps the edits in view when the edit workspace does not have the file, and a save creates it', async () => {
  render(<Deck />)
  await retitle('b.xbrief.json', 'Unsaved B')
  await retitle('a.xbrief.json', 'Saved A')
  await save('a.xbrief.json')

  expect(await screen.findByText(/Your unsaved plan edits are here/)).toBeInTheDocument()
  expect(await heading('b.xbrief.json')).toBe('Unsaved B')
  await save('b.xbrief.json')
  expect(mocks.files['workspace:w1/b.xbrief.json']).toBe(planText('Unsaved B'))
  await waitFor(() => expect(screen.queryByText(/Your unsaved plan edits are here/)).toBeNull())
  await waitFor(async () => expect(await heading('b.xbrief.json')).toBe('Unsaved B'))
  expect(usePlanDrafts.getState().drafts).toEqual({})
})

it('keeps the edits in view, for export only, when the workspace is gone', async () => {
  usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} })
  localStorage.clear()
  usePanesStore.getState().ensureHome(DECK)
  usePanesStore.getState().addPane(DECK, { paneType: 'code', label: 'a.xbrief.json', explorerRootId: 'issue:PAN-1', explorerPath: 'a.xbrief.json' })
  mocks.files['issue:PAN-1/a.xbrief.json'] = planText('A')
  const { unmount } = render(<Deck />)
  await retitle('a.xbrief.json', 'Unsaved A')
  unmount()
  mocks.goneRoots.add('issue:PAN-1')
  render(<Deck />)
  expect(await screen.findByText(/workspace no longer exists. Your unsaved plan edits are here/)).toBeInTheDocument()
  const plan = await viewer('a.xbrief.json')
  expect(plan.getByRole('heading', { level: 1 })).toHaveTextContent('Unsaved A')
  expect(plan.getByRole('button', { name: 'Export copy' })).toBeTruthy()
  expect(plan.queryByRole('button', { name: 'Review & save' })).toBeNull()
})

it('leaves no draft behind when the tab is switched during a save', async () => {
  mocks.files['issue:PAN-1/a.xbrief.json'] = planText('A')
  usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} })
  localStorage.clear()
  usePanesStore.getState().ensureHome(DECK)
  usePanesStore.getState().addPane(DECK, { paneType: 'code', label: 'a.xbrief.json', explorerRootId: 'issue:PAN-1', explorerPath: 'a.xbrief.json' })
  let finish = () => {}
  mocks.beforeWrite = new Promise<void>((done) => { finish = done })
  const { unmount } = render(<Deck />)
  await retitle('a.xbrief.json', 'Saved A')
  await save('a.xbrief.json')
  unmount()
  await act(async () => { finish() })
  await waitFor(() => expect(mocks.writes).toEqual(['issue:PAN-1/a.xbrief.json']))
  await waitFor(() => expect(usePlanDrafts.getState().drafts).toEqual({}))
})

it('keeps the edits when the tab cannot move after the save', async () => {
  mocks.beginEdits = [() => ({ rootId: 'workspace:w1', name: 'edit-1' }), () => { throw new Error('no workspace') }]
  render(<Deck />)
  await retitle('a.xbrief.json', 'Mine')
  await save('a.xbrief.json')
  expect(mocks.writes).toEqual(['workspace:w1/a.xbrief.json'])
  await waitFor(() => expect(Object.keys(usePlanDrafts.getState().drafts)).toEqual(['project:demo\u0000a.xbrief.json']))
  expect(await heading('a.xbrief.json')).toBe('Mine')
})

it('keeps edits made while an earlier save is still running, and can save them', async () => {
  mocks.files['issue:PAN-1/a.xbrief.json'] = planText('A')
  usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} })
  localStorage.clear()
  usePanesStore.getState().ensureHome(DECK)
  usePanesStore.getState().addPane(DECK, { paneType: 'code', label: 'a.xbrief.json', explorerRootId: 'issue:PAN-1', explorerPath: 'a.xbrief.json' })
  let finish = () => {}
  mocks.beforeWrite = new Promise<void>((done) => { finish = done })
  const { unmount } = render(<Deck />)
  await retitle('a.xbrief.json', 'First')
  await save('a.xbrief.json')
  expect(mocks.writes).toEqual([])
  unmount()
  render(<Deck />)
  await retitle('a.xbrief.json', 'Second')
  await act(async () => { finish() })
  mocks.beforeWrite = null
  await waitFor(() => expect(mocks.writes).toEqual(['issue:PAN-1/a.xbrief.json']))
  await waitFor(async () => expect(await heading('a.xbrief.json')).toBe('Second'))
  expect(Object.keys(usePlanDrafts.getState().drafts)).toEqual(['issue:PAN-1\u0000a.xbrief.json'])

  await save('a.xbrief.json')
  expect(mocks.files['issue:PAN-1/a.xbrief.json']).toBe(planText('Second'))
  expect(usePlanDrafts.getState().drafts).toEqual({})
})

it('shows the saved plan when the newer edits are reset', async () => {
  mocks.files['issue:PAN-1/a.xbrief.json'] = planText('A')
  usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} })
  localStorage.clear()
  usePanesStore.getState().ensureHome(DECK)
  usePanesStore.getState().addPane(DECK, { paneType: 'code', label: 'a.xbrief.json', explorerRootId: 'issue:PAN-1', explorerPath: 'a.xbrief.json' })
  let finish = () => {}
  mocks.beforeWrite = new Promise<void>((done) => { finish = done })
  const { unmount } = render(<Deck />)
  await retitle('a.xbrief.json', 'First')
  await save('a.xbrief.json')
  unmount()
  render(<Deck />)
  await retitle('a.xbrief.json', 'Second')
  await act(async () => { finish() })
  mocks.beforeWrite = null
  await waitFor(async () => expect(await heading('a.xbrief.json')).toBe('Second'))

  const plan = await viewer('a.xbrief.json')
  fireEvent.click(plan.getByRole('button', { name: 'Review & save' }))
  await act(async () => { fireEvent.click(plan.getByRole('button', { name: 'Reset draft' })) })
  await waitFor(async () => expect(await heading('a.xbrief.json')).toBe('First'))
})

it('refuses a save started after a reset once an earlier save on the same issue-root file lands', async () => {
  mocks.files['issue:PAN-1/a.xbrief.json'] = planText('A')
  usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} })
  localStorage.clear()
  usePanesStore.getState().ensureHome(DECK)
  usePanesStore.getState().addPane(DECK, { paneType: 'code', label: 'a.xbrief.json', explorerRootId: 'issue:PAN-1', explorerPath: 'a.xbrief.json' })
  let finish = () => {}
  mocks.beforeWrite = new Promise<void>((done) => { finish = done })
  const { unmount } = render(<Deck />)
  await retitle('a.xbrief.json', 'First')
  await save('a.xbrief.json')
  unmount()
  render(<Deck />)
  const plan = await viewer('a.xbrief.json')
  fireEvent.click(plan.getByRole('button', { name: 'Review & save' }))
  await act(async () => { fireEvent.click(plan.getByRole('button', { name: 'Reset draft' })) })
  await retitle('a.xbrief.json', 'Second')
  mocks.beforeWrite = null
  await act(async () => { finish() })
  await waitFor(() => expect(mocks.writes).toEqual(['issue:PAN-1/a.xbrief.json']))

  await save('a.xbrief.json')
  expect(mocks.files['issue:PAN-1/a.xbrief.json']).toBe(planText('First'))
  const again = await viewer('a.xbrief.json')
  expect(again.getByRole('alert')).toHaveTextContent('The file changed on disk. Export a copy to preserve your draft.')
})

it('refuses a project-root save started after a reset once an earlier save on the same file lands', async () => {
  mocks.files['workspace:w1/a.xbrief.json'] = planText('A')
  let finish = () => {}
  mocks.beforeWrite = new Promise<void>((done) => { finish = done })
  const { unmount } = render(<Deck />)
  await retitle('a.xbrief.json', 'First')
  await save('a.xbrief.json')
  expect(mocks.writes).toEqual([])
  unmount()
  render(<Deck />)
  const plan = await viewer('a.xbrief.json')
  fireEvent.click(plan.getByRole('button', { name: 'Review & save' }))
  await act(async () => { fireEvent.click(plan.getByRole('button', { name: 'Reset draft' })) })
  await retitle('a.xbrief.json', 'Second')
  mocks.beforeWrite = null
  await act(async () => { finish() })
  await waitFor(() => expect(mocks.writes).toEqual(['workspace:w1/a.xbrief.json']))
  // The reset-then-edited draft was never rebased, so it still expects the pre-"First" version;
  // the move already retargeted the tab to the edit workspace root, so this retry is a plain
  // writable-root save, refused the same way a changed file always is.
  await save('a.xbrief.json')
  expect(mocks.files['workspace:w1/a.xbrief.json']).toBe(planText('First'))
  const again = await viewer('a.xbrief.json')
  expect(again.getByRole('alert')).toHaveTextContent('The file changed on disk. Export a copy to preserve your draft.')
})

it('moves edits made during a project save with the tab, and can save them', async () => {
  mocks.files['workspace:w1/a.xbrief.json'] = planText('A')
  let finish = () => {}
  mocks.beforeWrite = new Promise<void>((done) => { finish = done })
  const { unmount } = render(<Deck />)
  await retitle('a.xbrief.json', 'First')
  await save('a.xbrief.json')
  expect(mocks.writes).toEqual([])
  unmount()
  render(<Deck />)
  await retitle('a.xbrief.json', 'Second')
  await act(async () => { finish() })
  mocks.beforeWrite = null
  await waitFor(() => expect(mocks.writes).toEqual(['workspace:w1/a.xbrief.json']))
  await waitFor(() => expect(Object.keys(usePlanDrafts.getState().drafts)).toEqual(['workspace:w1\u0000a.xbrief.json']))
  await waitFor(async () => expect(await heading('a.xbrief.json')).toBe('Second'))

  await save('a.xbrief.json')
  expect(mocks.writes).toEqual(['workspace:w1/a.xbrief.json', 'workspace:w1/a.xbrief.json'])
  expect(mocks.files['workspace:w1/a.xbrief.json']).toBe(planText('Second'))
  expect(usePlanDrafts.getState().drafts).toEqual({})
})

it('does not replace edits made while the tab moves when the move fails', async () => {
  let rejectMove = (_error: unknown) => {}
  mocks.beginEdits = [
    () => ({ rootId: 'workspace:w1', name: 'edit-1' }),
    () => new Promise<{ rootId: string; name: string }>((_resolve, reject) => { rejectMove = reject }),
  ]
  const { unmount } = render(<Deck />)
  await retitle('a.xbrief.json', 'First')
  await save('a.xbrief.json')
  expect(mocks.writes).toEqual(['workspace:w1/a.xbrief.json'])
  unmount()
  render(<Deck />)
  await retitle('a.xbrief.json', 'Second')
  await act(async () => { rejectMove(new Error('no workspace')) })
  await waitFor(() => expect(Object.keys(usePlanDrafts.getState().drafts)).toEqual(['project:demo\u0000a.xbrief.json']))
  expect(await heading('a.xbrief.json')).toBe('Second')
})

it('leaves a draft the edit workspace already had on its own version', async () => {
  mocks.files['workspace:w1/a.xbrief.json'] = planText('A')
  const otherDoc = JSON.parse(planText('Other'))
  usePlanDrafts.setState({
    drafts: { 'workspace:w1\u0000a.xbrief.json': { doc: otherDoc, base: otherDoc, text: planText('Other'), signature: 'old' } },
  })
  render(<Deck />)
  await retitle('a.xbrief.json', 'Mine')
  await save('a.xbrief.json')
  expect(mocks.writes).toEqual(['workspace:w1/a.xbrief.json'])
  expect(usePlanDrafts.getState().drafts['workspace:w1\u0000a.xbrief.json']?.signature).toBe('old')
})

it('warns before the page unloads while any plan has unsaved edits', async () => {
  const leave = () => {
    const event = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(event)
    return event.defaultPrevented
  }
  render(<Deck />)
  await retitle('b.xbrief.json', 'Unsaved B')
  cleanup() // The tab is not on screen, but its edits still exist.
  expect(leave()).toBe(true)
  act(() => usePlanDrafts.setState({ drafts: {} }))
  expect(leave()).toBe(false)
})
