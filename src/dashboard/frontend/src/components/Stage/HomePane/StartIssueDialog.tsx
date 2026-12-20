import { useState, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { selectIssues, useDashboardStore } from '../../../lib/store'
import { refreshDashboardState } from '../../../lib/refresh-dashboard-state'
import { useDeckProjects } from '../../frame/deck/useDeckProjects'
import { useDeckDialogs } from '../../frame/deck/useIssueSessionActions'
import { isRunningAgentStatus, navigateToIssue } from '../../AgentPillPopoverRow'
import { fetchRegisteredProjects, findRegisteredProject, type RegisteredProject } from '../../CommandDeck/UnknownProjectState'
import type { ProjectFeature } from '../../CommandDeck/ProjectTree/ProjectNode'
import type { Issue } from '../../../types'
import { Modal } from '../../shared/Modal'
import form from '../../shared/ModalForm.module.css'
import { openIssuePlanDialog, startIssueAgent } from './startIssue'
import { ConnectTrackerNotice } from './ConnectTrackerNotice'
import { CreateIssueActions, CreateIssueForm, CreateIssueProblem } from './CreateIssueForm'
import { fetchIssueTracker, issueTrackerQueryKey } from './projectIssuesApi'
import { StartIssueSearch } from './StartIssueSearch'
import { useStartIssueDialogStore, type StartIssueDialogOptions } from './startIssueDialogStore'
import { buildIssueOptions, createRowLabel, parseProjectIssueId, type IssueOption } from './startIssueOptions'
import { useCreateIssue } from './useCreateIssue'

export interface StartIssueDialogProps {
  /** The project to search; undefined until one is chosen. */
  project: RegisteredProject | undefined
  /** The Project select, for a caller with no project of its own. */
  projectField?: ReactNode
  features: readonly ProjectFeature[]
  onClose: () => void
  /** The text in the field when the dialog opens. */
  initialQuery?: string
  /** Open on the create step, with `initialQuery` as the title. */
  initialCreate?: boolean
  /** Called once, when an issue was opened, planned, started or created; never on cancel. */
  onFinished?: () => void
}

/** What the last start of `issueId` answered, shown while that issue is in the field. */
interface StartNotice {
  issueId: string
  warnings?: string[]
  error?: string
}

function submitLabel(target: IssueOption | undefined): string {
  if (!target) return 'Start'
  if (target.outcome === 'plan') return `Plan ${target.issueId}…`
  return target.outcome === 'open' ? `Open ${target.issueId}` : `Start ${target.issueId}`
}

/** Renders the dialog while the store says it is open; mounted once in main.tsx (PAN-6887). */
export function StartIssueDialogHost() {
  const { open, projectKey, chooseProject, query, create, onFinished, close } = useStartIssueDialogStore()
  if (!open) return null
  return (
    <StartIssueDialogForProject
      projectKey={projectKey}
      chooseProject={chooseProject}
      query={query}
      create={create}
      onFinished={onFinished}
      onClose={close}
    />
  )
}

function StartIssueDialogForProject({ projectKey, chooseProject, query, create, onFinished, onClose }: StartIssueDialogOptions & { onClose: () => void }) {
  const { data: registered = [], isFetched } = useQuery({ queryKey: ['registered-projects'], queryFn: fetchRegisteredProjects })
  const { projects: deckProjects } = useDeckProjects()
  const [chosenKey, setChosenKey] = useState<string | null>(null)

  const project = findRegisteredProject(registered, chosenKey ?? projectKey ?? null)
  const deckProject = project && (
    deckProjects.find((candidate) => candidate.key === project.key) ?? deckProjects.find((candidate) => candidate.name === project.name)
  )
  // Without the project it was opened for, the dialog can only ask for one.
  const showSelect = chooseProject || (isFetched && !project) || chosenKey !== null

  return (
    <StartIssueDialog
      project={project}
      features={deckProject?.features ?? []}
      onClose={onClose}
      initialQuery={query}
      initialCreate={create}
      onFinished={onFinished}
      projectField={showSelect && (
        <label className={form.field}>
          <span className={form.label}>Project</span>
          <select className={form.select} value={project?.key ?? ''} onChange={(event) => setChosenKey(event.target.value)}>
            {!project && <option value="" disabled>Choose a project</option>}
            {registered.map(({ key, name }) => <option key={key} value={key}>{name ?? key}</option>)}
          </select>
        </label>
      )}
    />
  )
}

/**
 * Start an issue (PAN-5294 G-D9, PAN-6887): search the project's issues and
 * choose one. An issue somebody works on opens at once. A planned or unplanned
 * one goes into the field first, and a second Enter or the button starts its
 * agent or opens the plan dialog, so one key press never spends money. The last
 * row opens the create step, which makes an issue in the project's own tracker.
 */
export function StartIssueDialog({
  project, projectField, features, onClose, initialQuery = '', initialCreate = false, onFinished,
}: StartIssueDialogProps) {
  const queryClient = useQueryClient()
  const issues = useDashboardStore(selectIssues) as Issue[]
  const derivedById = useDashboardStore((s) => s.derivedIssueStateByIssueId)
  const agentsById = useDashboardStore((s) => s.agentsById)
  const [query, setQuery] = useState(initialQuery)
  const [pending, setPending] = useState(false)
  const [notice, setNotice] = useState<StartNotice | null>(null)
  const [creating, setCreating] = useState(initialCreate)
  const [reported, setReported] = useState(false)
  const { data: tracker } = useQuery({
    queryKey: issueTrackerQueryKey(project?.key),
    queryFn: () => fetchIssueTracker(project!.key),
    enabled: project !== undefined,
    // A key or repository added since the last open must count.
    staleTime: 0,
  })

  const prefixes = project?.issuePrefixes ?? []
  const activeIssueIds = new Set(
    Object.values(agentsById).flatMap((agent) => (agent.issueId && isRunningAgentStatus(agent.status) ? [agent.issueId.toUpperCase()] : [])),
  )
  const { options, hidden } = buildIssueOptions({ query, prefixes, issues, features, derivedById, activeIssueIds })
  // The issue whose ID is in the field: buildIssueOptions always lists it first.
  const target = parseProjectIssueId(query, prefixes) === null ? undefined : options[0]
  const shown = notice && notice.issueId === target?.issueId ? notice : null

  // An issue created here can also be started here: that is still one finish.
  const finish = () => {
    if (reported) return
    setReported(true)
    onFinished?.()
  }

  const changeQuery = (next: string) => {
    setQuery(next)
    setNotice(null)
  }

  const start = async (issueId: string, acknowledged: boolean) => {
    setPending(true)
    setNotice((current) => (current?.error === undefined ? current : null))
    const result = await startIssueAgent(issueId, { acknowledged })
    setPending(false)
    switch (result.kind) {
      case 'started':
        toast.success(`Started ${issueId}`)
        void refreshDashboardState(queryClient)
        finish()
        onClose()
        return
      case 'needs-ack':
        setNotice({ issueId, warnings: result.warnings })
        return
      case 'recovery':
        onClose()
        return
      case 'codex-blocked':
      case 'error':
        setNotice({ issueId, error: result.message })
    }
  }

  const open = (issueId: string) => {
    navigateToIssue(issueId)
    finish()
    onClose()
  }

  const submit = () => {
    if (!target || pending) return
    if (target.outcome === 'start') {
      void start(target.issueId, false)
    } else if (target.outcome === 'open') {
      open(target.issueId)
    } else {
      openIssuePlanDialog(target.issueId)
      finish()
      onClose()
    }
  }

  const choose = (option: IssueOption, by: 'key' | 'mouse') => {
    if (option.outcome === 'open') open(option.issueId)
    else if (option.issueId !== target?.issueId) changeQuery(option.issueId)
    // The second click of a double click lands here too, so only the key submits.
    else if (by === 'key') submit()
  }

  // The create step's first title, by the rule the create row uses.
  const initialTitle = initialCreate && parseProjectIssueId(query, prefixes) === null ? query.trim() : ''
  const draft = useCreateIssue(project?.key, (created, plan) => {
    finish()
    if (plan) {
      const now = new Date().toISOString()
      useDeckDialogs.getState().setPlanDialogIssue({
        id: created.issueId, identifier: created.issueId, title: created.title, description: created.description, status: 'Todo',
        priority: 0, labels: [], url: created.url, createdAt: now, updatedAt: now,
      })
      onClose()
      return
    }
    toast.success(`Created ${created.issueId}`)
    setCreating(false)
    changeQuery(created.issueId)
  }, initialTitle)
  const projectName = project?.name ?? project?.key ?? ''

  const startProblem = shown?.warnings ? (
    <div role="alert" className="flex flex-col gap-2 text-[13px]">
      <p className="text-state-needs-you">Starting {shown.issueId} needs your acknowledgement:</p>
      <ul className="list-disc pl-5 text-body-foreground">
        {shown.warnings.map((warning) => <li key={warning}>{warning}</li>)}
      </ul>
    </div>
  ) : shown?.error !== undefined ? (
    <p role="alert" className={form.error}>{shown.error}</p>
  ) : null

  const createProblem = draft.phase.kind === 'failed' || draft.phase.kind === 'uncertain'
    ? <CreateIssueProblem draft={draft} view={tracker} />
    : null
  const problem = creating ? createProblem : startProblem

  return (
    <Modal
      title="Start an issue"
      onClose={onClose}
      dismissible={draft.phase.kind !== 'sending'}
      onKeyDown={(event) => {
        if (!creating || event.key !== 'Escape') return
        // Escape leaves the create step, not the dialog, and never a running request.
        event.preventDefault()
        event.stopPropagation()
        if (draft.phase.kind !== 'sending') setCreating(false)
      }}
      onSubmit={(event) => {
        event.preventDefault()
        if (creating) draft.submit()
        else submit()
      }}
      pinned={problem && <div className="pb-3">{problem}</div>}
      footer={creating ? <CreateIssueActions draft={draft} onBack={() => setCreating(false)} /> : <>
        <button type="button" className={form.button} onClick={onClose}>Cancel</button>
        {shown?.warnings ? (
          <button type="button" className={form.primaryButton} disabled={pending} onClick={() => void start(shown.issueId, true)}>
            Start anyway
          </button>
        ) : (
          <button type="submit" className={form.primaryButton} disabled={!target || pending}>{submitLabel(target)}</button>
        )}
      </>}
    >
      <div className={form.form}>
        {!creating && projectField}
        {creating && <CreateIssueForm draft={draft} view={tracker} projectName={projectName} />}
        {!creating && project && tracker?.status === 'suggest-github' && (
          <ConnectTrackerNotice projectKey={project.key} projectName={projectName} githubRepo={tracker.githubRepo} />
        )}
        {!creating && project && (
          <StartIssueSearch
            query={query}
            onQueryChange={changeQuery}
            placeholder={`Search by title or ID, for example ${prefixes[0] ?? 'ISSUE'}-123`}
            options={options}
            hidden={hidden}
            onChoose={choose}
            tracker={tracker}
            projectName={projectName}
            createLabel={createRowLabel(query, prefixes)}
            onCreate={() => {
              draft.begin(parseProjectIssueId(query, prefixes) === null ? query.trim() : '')
              setCreating(true)
            }}
            onLeave={onClose}
          />
        )}
      </div>
    </Modal>
  )
}
