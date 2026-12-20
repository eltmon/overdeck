import { useState } from 'react'
import { createProjectIssue } from './projectIssuesApi'

export interface CreatedIssue { issueId: string; url: string; title: string; description: string }

type Phase =
  | { kind: 'idle' }
  | { kind: 'sending' }
  | { kind: 'failed'; message: string }
  /** `plan` is the action to repeat: whether the plan dialog opens after the create. */
  | { kind: 'uncertain'; plan: boolean }

const IDLE: Phase = { kind: 'idle' }

/**
 * The draft and the one request of the create step (PAN-6887). The draft
 * survives going back to the search, and an uncertain answer stays until a
 * person sends the request again or writes about another issue.
 */
export function useCreateIssue(
  projectKey: string | undefined,
  onCreated: (issue: CreatedIssue, plan: boolean) => void,
  initialTitle = '',
) {
  const [title, setTitle] = useState(initialTitle)
  const [description, setDescription] = useState('')
  const [last, setLast] = useState<{ projectKey: string | undefined; phase: Phase }>({ projectKey, phase: IDLE })
  // What another project's tracker answered says nothing about this one.
  const phase = last.projectKey === projectKey ? last.phase : IDLE
  const ready = title.trim() !== '' && phase.kind !== 'sending'

  const send = async (plan: boolean) => {
    if (!projectKey || !ready) return
    setLast({ projectKey, phase: { kind: 'sending' } })
    const result = await createProjectIssue(projectKey, { title, ...(description ? { description } : {}) })
    if (result.kind !== 'created') {
      setLast({ projectKey, phase: result.kind === 'failed' ? result : { kind: 'uncertain', plan } })
      return
    }
    setTitle('')
    setDescription('')
    setLast({ projectKey, phase: IDLE })
    // The server stores the title with single spaces.
    onCreated({ issueId: result.issueId, url: result.url, title: title.trim().replace(/\s+/g, ' '), description }, plan)
  }

  return {
    title,
    setTitle,
    description,
    setDescription,
    phase,
    ready,
    /** Enter the create step with the search text as the title; empty text keeps the draft. */
    begin: (text: string) => {
      if (text === '' || text === title) return
      setTitle(text)
      setLast({ projectKey, phase: IDLE })
    },
    send,
    /** The form's own submit. An uncertain create is repeated only by its button, never by Enter. */
    submit: () => {
      if (phase.kind !== 'uncertain') void send(false)
    },
  }
}

export type CreateIssueDraft = ReturnType<typeof useCreateIssue>
