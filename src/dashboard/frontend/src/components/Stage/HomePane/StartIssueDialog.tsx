import { useMemo, useState, type FormEvent, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { useDashboardStore } from '../../../lib/store'
import { refreshDashboardState } from '../../../lib/refresh-dashboard-state'
import { useDeckProjects } from '../../frame/deck/useDeckProjects'
import { useDeckDialogs } from '../../frame/deck/useIssueSessionActions'
import { hasActiveWorkSession } from '../../CommandDeck/pipeline-helpers'
import { fetchRegisteredProjects, findRegisteredProject, type RegisteredProject } from '../../CommandDeck/UnknownProjectState'
import type { ProjectFeature } from '../../CommandDeck/ProjectTree/ProjectNode'
import type { DerivedIssueState, Issue } from '../../../types'
import { Modal } from '../../shared/Modal'
import form from '../../shared/ModalForm.module.css'
import { startIssueAgent } from './startIssue'
import { useStartIssueDialogStore, type StartIssueDialogOptions } from './startIssueDialogStore'

export interface StartIssueDialogProps {
  /** The project to search; undefined until one is chosen. */
  project: RegisteredProject | undefined
  /** The Project select, for a caller with no project of its own. */
  projectField?: ReactNode
  features: readonly ProjectFeature[]
  onClose: () => void
}

const MAX_LISTED = 12
const STARTABLE_STATES = new Set<DerivedIssueState['state'] | undefined>(['backlog', 'planned', undefined])

function derivedFor(byId: Record<string, DerivedIssueState>, issueId: string): DerivedIssueState | undefined {
  return byId[issueId] ?? byId[issueId.toUpperCase()] ?? byId[issueId.toLowerCase()]
}

function issueNumber(issueId: string): number {
  const n = Number(issueId.split('-').pop())
  return Number.isFinite(n) ? n : -1
}

/** Open the deck PlanDialog for `issueId` exactly as useIssueSessionActions' handleOpenPlanDialog does. */
function openPlanDialog(issueId: string) {
  const issues = useDashboardStore.getState().issuesRaw as Issue[]
  const found = issues.find((i) => i.identifier.toLowerCase() === issueId.toLowerCase())
  const issue = found ?? ({
    id: issueId, identifier: issueId, title: issueId, status: 'Todo',
    priority: 0, labels: [], url: '', createdAt: '', updatedAt: '',
  } as unknown as Issue)
  useDeckDialogs.getState().setPlanDialogIssue(issue)
}

const BUTTON = 'inline-flex h-9 items-center rounded-lg border border-border bg-card px-3 text-[13px] text-foreground hover:bg-accent disabled:cursor-not-allowed disabled:opacity-60'
const PRIMARY = 'inline-flex h-9 items-center rounded-lg border border-primary bg-primary px-3 text-[13px] text-primary-foreground disabled:cursor-not-allowed disabled:opacity-60'

/** Renders the dialog while the store says it is open; mounted once in main.tsx (PAN-6887). */
export function StartIssueDialogHost() {
  const { open, projectKey, chooseProject, close } = useStartIssueDialogStore()
  if (!open) return null
  return <StartIssueDialogForProject projectKey={projectKey} chooseProject={chooseProject} onClose={close} />
}

function StartIssueDialogForProject({ projectKey, chooseProject, onClose }: StartIssueDialogOptions & { onClose: () => void }) {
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
 * PAN-5294 G-D9 — the Start an issue dialog: type an id or pick one of
 * this project's startable issues. A planned issue starts its work agent;
 * anything else opens the deck PlanDialog.
 */
export function StartIssueDialog({ project, projectField, features, onClose }: StartIssueDialogProps) {
  const queryClient = useQueryClient()
  const derivedById = useDashboardStore((s) => s.derivedIssueStateByIssueId)
  const [value, setValue] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [warnings, setWarnings] = useState<string[] | null>(null)

  const startable = useMemo(
    () => features
      .filter((f) => STARTABLE_STATES.has(derivedFor(derivedById, f.issueId)?.state) && !hasActiveWorkSession(f))
      .sort((a, b) => issueNumber(b.issueId) - issueNumber(a.issueId))
      .slice(0, MAX_LISTED),
    [features, derivedById],
  )

  const issueId = value.trim().toUpperCase()
  const planned = issueId !== '' && derivedFor(derivedById, issueId)?.state === 'planned'
  const label = issueId === '' ? 'Start' : planned ? `Start ${issueId}` : `Plan ${issueId}…`

  const start = async (acknowledged: boolean) => {
    setPending(true)
    setError(null)
    const result = await startIssueAgent(issueId, { acknowledged })
    setPending(false)
    switch (result.kind) {
      case 'started':
        toast.success(`Started ${issueId}`)
        void refreshDashboardState(queryClient)
        onClose()
        return
      case 'needs-ack':
        setWarnings(result.warnings)
        return
      case 'recovery':
        onClose()
        return
      case 'codex-blocked':
      case 'error':
        setWarnings(null)
        setError(result.message)
    }
  }

  const submit = (event?: FormEvent<HTMLFormElement>) => {
    event?.preventDefault()
    if (!issueId || pending) return
    if (planned) {
      void start(false)
      return
    }
    openPlanDialog(issueId)
    onClose()
  }

  const pinned = warnings ? (
    <div role="alert" className="flex flex-col gap-2 text-[13px]">
      <p className="text-state-needs-you">Starting {issueId} needs your acknowledgement:</p>
      <ul className="list-disc pl-5 text-body-foreground">
        {warnings.map((warning) => <li key={warning}>{warning}</li>)}
      </ul>
    </div>
  ) : error ? (
    <p role="alert" className="text-[13px] text-destructive">{error}</p>
  ) : null

  return (
    <Modal
      title="Start an issue"
      onClose={onClose}
      onSubmit={submit}
      pinned={pinned}
      footer={<>
        <button type="button" className={BUTTON} onClick={onClose}>Cancel</button>
        {warnings ? (
          <button type="button" className={PRIMARY} disabled={pending} onClick={() => void start(true)}>
            Start anyway
          </button>
        ) : (
          <button type="submit" className={PRIMARY} disabled={!issueId || pending}>{label}</button>
        )}
      </>}
    >
      {projectField && <div className="pb-3">{projectField}</div>}
      {project && <label className="flex flex-col gap-1.5 text-[13px]">
        <span className="text-muted-foreground">Issue</span>
        <input
          aria-label="Issue"
          value={value}
          placeholder={`${project.issuePrefixes?.[0] ?? 'ISSUE'}-123`}
          onChange={(event) => {
            setValue(event.target.value)
            setWarnings(null)
            setError(null)
          }}
          className="h-9 rounded-md border border-border bg-background px-2.5 font-mono text-[13px] text-foreground outline-none focus:border-ring"
        />
      </label>}
      {project && startable.length > 0 && (
        <div className="mt-3 flex flex-col" role="list" aria-label="Startable issues">
          {startable.map((feature) => (
            <button
              key={feature.issueId}
              type="button"
              role="listitem"
              onClick={() => {
                setValue(feature.issueId)
                setWarnings(null)
                setError(null)
              }}
              className="list-row grid items-center gap-3 rounded-md px-2 py-1.5 text-left"
              style={{ gridTemplateColumns: '92px minmax(0,1fr) 70px' }}
            >
              <span className="font-mono text-[12px] text-muted-foreground">{feature.issueId}</span>
              <span className="truncate text-[13px] text-foreground">{feature.title}</span>
              <span className="text-right text-[12px] text-muted-foreground">
                {derivedFor(derivedById, feature.issueId)?.state === 'planned' ? 'planned' : 'not planned'}
              </span>
            </button>
          ))}
        </div>
      )}
    </Modal>
  )
}
