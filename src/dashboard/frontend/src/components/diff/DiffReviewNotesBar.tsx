/**
 * The review notes bar above a diff (PAN-6041, ORCA-4, PRD §5.10): shown while the review scope
 * has notes. "Copy all" copies the review notes as markdown, "Clear" deletes them, "Send (n)" opens
 * the same Send-to popover the browser notes tray uses, with a review note source.
 */
import { reviewNotesContext } from '@overdeck/contracts'
import { lazy, Suspense, useState } from 'react'
import { toast } from 'sonner'

import { useAttachedReviewNoteIds } from '../../lib/composerContextChips'
import { clearReviewNotes, useReviewNotes } from '../../lib/diffReviewNotes'
import { useNotesInFlight } from '../../lib/noteDelivery'
import type { NoteOwner } from '../../lib/noteSendTargets'

// Loaded on the first Send: the popover's chain (useCreateConversation → newConversationDefaults)
// fetches /api/settings when imported, which a diff view that never sends should not do.
const SendToPopover = lazy(() => import('../Stage/panes/browser/design/SendToPopover').then((module) => ({ default: module.SendToPopover })))

export interface DiffReviewNotesBarProps {
  readonly scopeKey: string
  /** How the scope reads in the notes and the popover: a conversation title or an issue id. */
  readonly scopeLabel: string
  readonly owner: NoteOwner
  readonly deckKey: string | null
  readonly attachTarget: { readonly name: string; readonly title: string } | null
}

export function DiffReviewNotesBar({ scopeKey, scopeLabel, owner, deckKey, attachTarget }: DiffReviewNotesBarProps) {
  const notes = useReviewNotes(scopeKey)
  const attached = useAttachedReviewNoteIds(scopeKey)
  const inFlight = useNotesInFlight()
  const [anchor, setAnchor] = useState<DOMRect | null | undefined>(undefined)
  if (notes.length === 0) return null
  // Notes attached to a composer or held by a send in flight are not sent again.
  const sendable = notes.filter((note) => !attached.has(note.id) && !inFlight.has(note.id))

  const copyAll = () => {
    navigator.clipboard
      .writeText(reviewNotesContext(notes, scopeLabel).body)
      .then(() => toast('Copied the review notes'))
      .catch((error: unknown) => toast(`Couldn't copy: ${error instanceof Error ? error.message : String(error)}`))
  }

  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1 text-xs" data-testid="diff-review-notes-bar">
      <span className="font-medium text-foreground">Review notes ({notes.length})</span>
      <span className="ml-auto flex items-center gap-1">
        <button type="button" className="rounded px-1.5 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground" onClick={copyAll}>
          Copy all
        </button>
        <button type="button" className="rounded px-1.5 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground" onClick={() => clearReviewNotes(scopeKey)}>
          Clear
        </button>
        <button
          type="button"
          className="rounded border border-border px-1.5 py-0.5 text-foreground hover:bg-accent disabled:opacity-50"
          disabled={sendable.length === 0}
          title={sendable.length === 0 ? 'These notes are attached to a composer or being sent.' : undefined}
          onClick={(event) => setAnchor(event.currentTarget.getBoundingClientRect())}
        >
          Send ({sendable.length})
        </button>
      </span>
      {anchor !== undefined ? (
        <Suspense fallback={null}>
        <SendToPopover
          source={{ kind: 'review', scopeKey, scopeLabel, noteIds: sendable.map((note) => note.id) }}
          owner={owner}
          deckKey={deckKey}
          attachTarget={attachTarget}
          anchor={anchor}
          onClose={() => setAnchor(undefined)}
        />
        </Suspense>
      ) : null}
    </div>
  )
}
