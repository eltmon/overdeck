/** PAN-6899: the state behind Project Home's message box. */
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadDraft, saveDraft } from '../../../lib/composerDraft'
import type { CreateConversationResult } from '../../frame/deck/useCreateConversation'
import { getConversationAttachments, resetComposerStore, useComposerStore } from '../../../lib/composerStore'
import { draftIdFor, resetFirstMessageDrafts } from '../../../lib/firstMessageDraft'
import { useHomeMessageBox, type CreateFromHome } from './useHomeMessageBox'

const DRAFT = 'project-home:overdeck'
const create = vi.fn<CreateFromHome>()

function setup(deckKey = 'overdeck') {
  return renderHook(() => useHomeMessageBox({ deckKey, projectKey: deckKey, onNewConversation: create }))
}

/** Leave the next create pending until the returned function answers it. */
function pendingCreate() {
  let answer!: (result: CreateConversationResult) => void
  create.mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
  return (result: CreateConversationResult) => act(async () => answer(result))
}

beforeEach(() => {
  localStorage.clear()
  create.mockReset().mockResolvedValue({ name: 'conv-new' })
})
afterEach(() => {
  cleanup()
  resetFirstMessageDrafts()
  resetComposerStore()
})

/** An uploaded file in the draft; returns the draft's id. */
function attached(): string {
  const id = draftIdFor(DRAFT)
  useComposerStore.getState().restoreAttachments(`home-draft:${id}`, [
    { id: 'f1', kind: 'file', file: new File(['x'], 'notes.md'), serverPath: '/draft/notes.md', error: null },
  ])
  return id
}

describe('useHomeMessageBox', () => {
  it('sends the message, deletes the draft and closes', async () => {
    const { result } = setup()
    act(() => result.current.expand())
    saveDraft(DRAFT, '  Fix it  ')
    await act(() => result.current.send({ message: 'Fix it' }))
    expect(create.mock.calls).toEqual([['overdeck', 'Fix it']])
    expect(loadDraft(DRAFT)).toBe('')
    expect(result.current).toMatchObject({ open: false, hasDraft: false, busy: false, error: null, returnFocus: false })
  })

  it('sends no message for an empty request', async () => {
    const { result } = setup()
    await act(() => result.current.send({}))
    expect(create.mock.calls).toEqual([['overdeck', undefined]])
  })

  it('keeps the box and the draft after an error, and clears the error on the next try', async () => {
    create.mockResolvedValueOnce({ error: 'no capacity' })
    const { result } = setup()
    act(() => result.current.expand())
    saveDraft(DRAFT, 'Fix it')
    await act(() => result.current.send({ message: 'Fix it' }))
    expect(result.current).toMatchObject({ open: true, busy: false, error: 'no capacity' })
    expect(loadDraft(DRAFT)).toBe('Fix it')

    const answer = pendingCreate()
    act(() => void result.current.send({ message: 'Fix it' }))
    expect(result.current).toMatchObject({ busy: true, error: null })
    await answer({ name: 'conv-new' })
    expect(result.current.open).toBe(false)
  })

  it('refuses a second send and a collapse while one is pending', async () => {
    const answer = pendingCreate()
    const { result } = setup()
    act(() => result.current.expand())
    act(() => void result.current.send({ message: 'Fix it' }))
    act(() => {
      void result.current.send({ message: 'Fix it' })
      result.current.collapse()
    })
    expect(create).toHaveBeenCalledTimes(1)
    expect(result.current).toMatchObject({ open: true, busy: true })
    await answer({ name: 'conv-new' })
  })

  it('deletes the draft when Home unmounted before the answer', async () => {
    const answer = pendingCreate()
    const { result, unmount } = setup()
    saveDraft(DRAFT, 'Fix it')
    act(() => void result.current.send({ message: 'Fix it' }))
    unmount()
    expect(loadDraft(DRAFT)).toBe('Fix it')
    await answer({ name: 'conv-new' })
    expect(loadDraft(DRAFT)).toBe('')
  })

  it('reports a draft after a collapse and on the next mount, one per deck', () => {
    const { result } = setup()
    expect(result.current.hasDraft).toBe(false)
    act(() => result.current.expand())
    saveDraft(DRAFT, 'Fix it')
    act(() => result.current.collapse())
    expect(result.current).toMatchObject({ open: false, hasDraft: true, returnFocus: true })

    const other = setup('myn')
    expect(other.result.current.hasDraft).toBe(false)
    saveDraft('project-home:myn', 'Other text')
    act(() => other.result.current.finishWithIssue())
    expect(loadDraft('project-home:myn')).toBe('')
    expect(setup().result.current.hasDraft).toBe(true)
  })

  it('passes files and a /pan command on, and forgets the files once the conversation exists (PAN-7493)', async () => {
    const id = attached()
    const { result } = setup()
    expect(result.current.hasDraft).toBe(true)
    create.mockResolvedValueOnce({ error: 'no capacity' })
    const files = { attachments: ['/draft/notes.md'], draftId: id }
    await act(() => result.current.send(files))
    expect(getConversationAttachments(`home-draft:${id}`)).toHaveLength(1)

    await act(() => result.current.send({ message: 'Read it', ...files }))
    expect(getConversationAttachments(`home-draft:${id}`)).toEqual([])
    expect(result.current.hasDraft).toBe(false)
    expect(draftIdFor(DRAFT)).not.toBe(id)
    await act(() => result.current.send({ command: '/pan status' }))
    expect(create.mock.calls).toEqual([
      ['overdeck', undefined, files],
      ['overdeck', 'Read it', files],
      ['overdeck', undefined, { command: '/pan status' }],
    ])
  })

  it('keeps the files when the text was used for an issue (PAN-7493)', () => {
    const id = attached()
    const { result } = setup()
    act(() => result.current.expand())
    saveDraft(DRAFT, 'PAN-1')
    act(() => result.current.finishWithIssue())
    expect(loadDraft(DRAFT)).toBe('')
    expect(result.current).toMatchObject({ open: false, hasDraft: true })
    expect(draftIdFor(DRAFT)).toBe(id)
    expect(getConversationAttachments(`home-draft:${id}`)).toHaveLength(1)
  })
})
