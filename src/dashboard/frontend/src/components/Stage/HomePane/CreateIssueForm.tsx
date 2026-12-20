import { PROJECT_ISSUE_DESCRIPTION_MAX_CHARS, PROJECT_ISSUE_TITLE_MAX_CHARS, type ProjectIssueTrackerView } from '@overdeck/contracts'
import form from '../../shared/ModalForm.module.css'
import { TRACKER_LABELS } from './projectIssuesApi'
import type { CreateIssueDraft } from './useCreateIssue'

type TrackerView = ProjectIssueTrackerView | undefined

const trackerLabel = (view: TrackerView) => (view?.status === 'ready' ? TRACKER_LABELS[view.tracker] : null)

/** The create step of Start an issue (PAN-6887): title and description. */
export function CreateIssueForm({ draft, view, projectName }: { draft: CreateIssueDraft; view: TrackerView; projectName: string }) {
  const sending = draft.phase.kind === 'sending'
  return (
    <div className="flex flex-col gap-3 pb-3">
      <p className={form.hint}>Creates an issue in {trackerLabel(view) ?? 'the tracker'} for {projectName}.</p>
      <label className={form.field}>
        <span className={form.label}>Title</span>
        <input
          type="text"
          autoFocus
          autoComplete="off"
          className={form.input}
          maxLength={PROJECT_ISSUE_TITLE_MAX_CHARS}
          readOnly={sending}
          value={draft.title}
          onChange={(event) => draft.setTitle(event.target.value)}
        />
      </label>
      <label className={form.field}>
        <span className={form.label}>Description (optional)</span>
        <textarea
          rows={6}
          className={form.textarea}
          maxLength={PROJECT_ISSUE_DESCRIPTION_MAX_CHARS}
          readOnly={sending}
          value={draft.description}
          onChange={(event) => draft.setDescription(event.target.value)}
        />
      </label>
    </div>
  )
}

/** Why the last create did not finish, shown above the buttons. */
export function CreateIssueProblem({ draft, view }: { draft: CreateIssueDraft; view: TrackerView }) {
  if (draft.phase.kind === 'failed') return <p role="alert" className={form.error}>{draft.phase.message}</p>
  if (draft.phase.kind !== 'uncertain') return null
  const name = trackerLabel(view)
  return (
    <div role="alert" className="flex flex-col gap-1 text-[13px]">
      <p className="text-state-needs-you">
        {name ?? 'The tracker'} did not confirm this. The issue may exist. Check before you create it again.
      </p>
      {view?.status === 'ready' && view.issuesUrl !== null && (
        <a className="self-start text-foreground underline" href={view.issuesUrl} target="_blank" rel="noreferrer">Open {name}</a>
      )}
    </div>
  )
}

export function CreateIssueActions({ draft, onBack }: { draft: CreateIssueDraft; onBack: () => void }) {
  const { phase, ready, send } = draft
  return (
    <>
      <button type="button" className={form.button} disabled={phase.kind === 'sending'} onClick={onBack}>Back</button>
      {phase.kind === 'uncertain' ? (
        <button type="button" className={form.primaryButton} disabled={!ready} onClick={() => void send(phase.plan)}>Create again</button>
      ) : (
        <>
          <button type="button" className={form.button} disabled={!ready} onClick={() => void send(true)}>Create and plan</button>
          <button type="submit" className={form.primaryButton} disabled={!ready}>{phase.kind === 'sending' ? 'Creating…' : 'Create'}</button>
        </>
      )}
    </>
  )
}
