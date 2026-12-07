import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }))
vi.mock('../../../hooks/useTheme', () => ({ useTheme: () => ({ resolvedTheme: 'dark' }) }))
vi.mock('../../../hooks/useDiffPreferences', () => ({
  useDiffPreferences: () => ({
    prefs: {
      diffRenderMode: 'stacked',
      diffWordWrap: false,
      lineDiffType: 'word-alt',
      diffIndicators: 'bars',
      hunkSeparators: 'line-info',
      expandUnchanged: false,
      collapsedContextThreshold: 1,
      lineHoverHighlight: 'disabled',
      disableLineNumbers: false,
      enableLineSelection: false,
      ignoreWhitespace: false,
    },
    update: vi.fn(),
  }),
}))
const captured = vi.hoisted(() => ({ props: [] as Array<Record<string, unknown>> }))
vi.mock('@pierre/diffs/react', () => ({
  Virtualizer: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  FileDiff: (props: Record<string, unknown> & { lineAnnotations?: Array<{ metadata: unknown }>; renderAnnotation?: (annotation: unknown) => ReactNode }) => {
    captured.props.push(props)
    return <div data-testid="file-diff">{props.lineAnnotations?.map((annotation, index) => <div key={index}>{props.renderAnnotation?.(annotation)}</div>)}</div>
  },
}))

import { addReviewNote, getReviewNotes, useDiffReviewNotesStore } from '../../../lib/diffReviewNotes'
import { DiffReviewNoteAnnotation } from '../DiffReviewNoteAnnotation'
import { PatchFiles } from '../PatchFiles'

// PAN-6041 (WI-12, ORCA-4): review notes under diff lines.

const SCOPE = 'issue:PAN-1'
const DRAFT = { path: 'src/a.ts', side: 'new' as const, startLine: 12, endLine: 14 }

const PATCH = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1 +1 @@
-old a
+new a
`

beforeEach(() => {
  localStorage.clear()
  useDiffReviewNotesStore.getState().reset()
  captured.props = []
})

afterEach(() => cleanup())

const comment = () => screen.getByRole('textbox', { name: 'Review note comment' })

describe('DiffReviewNoteAnnotation (PAN-6041)', () => {
  it('adds the draft on Enter with its path, side and lines, and keeps Shift+Enter for a new line', () => {
    const onCloseDraft = vi.fn()
    render(<DiffReviewNoteAnnotation scopeKey={SCOPE} annotation={{ kind: 'draft', draft: DRAFT }} onCloseDraft={onCloseDraft} />)
    fireEvent.change(comment(), { target: { value: 'Rename this' } })
    expect(fireEvent.keyDown(comment(), { key: 'Enter', shiftKey: true })).toBe(true)
    expect(getReviewNotes(SCOPE)).toEqual([])
    fireEvent.keyDown(comment(), { key: 'Enter' })
    expect(getReviewNotes(SCOPE)).toEqual([expect.objectContaining({ ...DRAFT, comment: 'Rename this' })])
    expect(onCloseDraft).toHaveBeenCalled()
  })

  it('refuses a 2001st character and cancels on Esc', () => {
    const onCloseDraft = vi.fn()
    render(<DiffReviewNoteAnnotation scopeKey={SCOPE} annotation={{ kind: 'draft', draft: DRAFT }} onCloseDraft={onCloseDraft} />)
    expect(comment()).toHaveAttribute('maxLength', '2000')
    fireEvent.change(comment(), { target: { value: 'x'.repeat(2001) } })
    expect((comment() as HTMLTextAreaElement).value).toHaveLength(2000)
    fireEvent.keyDown(comment(), { key: 'Escape' })
    expect(onCloseDraft).toHaveBeenCalled()
    expect(getReviewNotes(SCOPE)).toEqual([])
  })

  it('deletes a saved note', () => {
    const note = addReviewNote(SCOPE, { ...DRAFT, comment: 'Why?' })!
    render(<DiffReviewNoteAnnotation scopeKey={SCOPE} annotation={{ kind: 'note', note }} onCloseDraft={vi.fn()} />)
    expect(screen.getByText('Lines 12–14 · new')).toBeInTheDocument()
    act(() => fireEvent.click(screen.getByRole('button', { name: 'Delete' })))
    expect(getReviewNotes(SCOPE)).toEqual([])
  })
})

describe('PatchFiles review notes (PAN-6041)', () => {
  it('passes no gutter options without a review prop', () => {
    render(<PatchFiles patch={PATCH} cacheScope="t" />)
    const props = captured.props.at(-1)!
    expect(props.options).not.toHaveProperty('enableGutterUtility')
    expect(props.options).not.toHaveProperty('onGutterUtilityClick')
    expect(props).not.toHaveProperty('renderAnnotation')
  })

  it('opens a draft from the gutter and shows saved notes under their lines', () => {
    addReviewNote(SCOPE, { path: 'src/a.ts', side: 'old', startLine: 1, endLine: 1, comment: 'Saved' })
    render(<PatchFiles patch={PATCH} cacheScope="t" review={{ scopeKey: SCOPE }} />)
    let props = captured.props.at(-1)!
    expect(props.options).toMatchObject({ enableGutterUtility: true })
    expect(props.lineAnnotations).toEqual([expect.objectContaining({ side: 'deletions', lineNumber: 1 })])
    expect(screen.getByText('Saved')).toBeInTheDocument()
    act(() => (props.options as { onGutterUtilityClick: (range: unknown) => void }).onGutterUtilityClick({ start: 5, end: 3, side: 'additions' }))
    props = captured.props.at(-1)!
    expect(props.lineAnnotations).toContainEqual(
      expect.objectContaining({ side: 'additions', lineNumber: 5, metadata: { kind: 'draft', draft: { path: 'src/a.ts', side: 'new', startLine: 3, endLine: 5 } } }),
    )
    expect(screen.getByRole('textbox', { name: 'Review note comment' })).toBeInTheDocument()
  })
})
