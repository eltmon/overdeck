/**
 * A diff review note under its lines (PAN-6041, ORCA-4, PRD §5.10): a saved note with its line
 * range, comment and Delete, or the draft editor the gutter "+" opens. Enter adds the note,
 * Shift+Enter breaks the line, Esc cancels; a comment holds at most 2000 characters.
 */
import type { ReviewNote } from '@overdeck/contracts'
import { useState } from 'react'
import { toast } from 'sonner'

import { addReviewNote, removeReviewNotes, REVIEW_NOTES_FULL_MESSAGE, type ReviewNoteInput } from '../../lib/diffReviewNotes'

export const REVIEW_COMMENT_MAX_LENGTH = 2000

export type ReviewDraft = Omit<ReviewNoteInput, 'comment'>

export type ReviewAnnotation = { readonly kind: 'note'; readonly note: ReviewNote } | { readonly kind: 'draft'; readonly draft: ReviewDraft }

/** "Lines 12–14 · new" or "Line 3 · old". */
export function reviewRangeLabel(range: Pick<ReviewNote, 'startLine' | 'endLine' | 'side'>): string {
  const lines = range.startLine === range.endLine ? `Line ${range.startLine}` : `Lines ${range.startLine}–${range.endLine}`
  return `${lines} · ${range.side}`
}

function DraftEditor({ scopeKey, draft, onClose }: { scopeKey: string; draft: ReviewDraft; onClose: () => void }) {
  const [comment, setComment] = useState('')
  const add = () => {
    const text = comment.trim()
    if (!text) return
    if (!addReviewNote(scopeKey, { ...draft, comment: text })) {
      toast.error(REVIEW_NOTES_FULL_MESSAGE)
      return
    }
    onClose()
  }
  return (
    <div className="my-1 flex flex-col gap-1.5 rounded border border-border bg-background p-2 font-sans" data-review-draft>
      <span className="text-[11px] text-muted-foreground">{reviewRangeLabel(draft)}</span>
      <textarea
        aria-label="Review note comment"
        placeholder="Comment on these lines…"
        maxLength={REVIEW_COMMENT_MAX_LENGTH}
        value={comment}
        autoFocus
        rows={3}
        className="w-full resize-y rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
        onChange={(event) => setComment(event.target.value.slice(0, REVIEW_COMMENT_MAX_LENGTH))}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            onClose()
          } else if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault()
            add()
          }
        }}
      />
      <div className="flex justify-end gap-2">
        <button type="button" className="rounded px-2 py-0.5 text-xs text-muted-foreground hover:bg-accent" onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          className="rounded border border-border px-2 py-0.5 text-xs text-foreground hover:bg-accent disabled:opacity-50"
          disabled={!comment.trim()}
          onClick={add}
        >
          Add note
        </button>
      </div>
    </div>
  )
}

export function DiffReviewNoteAnnotation({
  scopeKey,
  annotation,
  onCloseDraft,
}: {
  readonly scopeKey: string
  readonly annotation: ReviewAnnotation
  readonly onCloseDraft: () => void
}) {
  if (annotation.kind === 'draft') return <DraftEditor scopeKey={scopeKey} draft={annotation.draft} onClose={onCloseDraft} />
  const { note } = annotation
  return (
    <div className="my-1 flex items-start gap-2 rounded border border-border bg-background px-2 py-1.5 font-sans text-xs" data-review-note>
      <div className="min-w-0 flex-1">
        <div className="text-[11px] text-muted-foreground">{reviewRangeLabel(note)}</div>
        <p className="m-0 whitespace-pre-wrap text-foreground">{note.comment}</p>
      </div>
      <button
        type="button"
        className="shrink-0 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
        onClick={() => removeReviewNotes(scopeKey, [note.id])}
      >
        Delete
      </button>
    </div>
  )
}
