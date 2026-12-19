/**
 * The click-through side panel of one box (PAN-6725 FR-5, FR-6): the box's
 * changes grouped by source, each with an Open action. Open on a change whose
 * file is in this machine's checkout opens it in a code tab beside the map
 * (D-8); the caller supplies that action.
 */
import { X } from 'lucide-react'
import type { ArchMapBox, ImpactOpenTarget, ImpactViewBox, ImpactViewChange } from '@overdeck/contracts'
import { CHANGE_GROUPS, ROW_CAP, changeGroup, changeMeta, type ChangeGroup } from './changeMeta'
import { countLine } from './archMapStates'
import { ArchMapStateBadge } from './ArchMapStateBadge'

export interface ArchMapBoxPanelProps {
  /** The impact entry; null for an untouched box. */
  box: ImpactViewBox | null
  mapBox: ArchMapBox
  onOpen(target: ImpactOpenTarget): void
  onClose(): void
}

const NOT_HERE = "This file is not in this machine's checkout"

function ChangeRow({ change, onOpen }: { change: ImpactViewChange; onOpen(target: ImpactOpenTarget): void }) {
  const open = change.open
  return (
    <li className="flex items-center gap-2 py-1" data-testid="arch-map-change-row">
      <div className="min-w-0 flex-1">
        <div className="truncate font-mono text-[12px] text-foreground" title={change.path}>{change.path}</div>
        <div className="truncate text-[11px] text-muted-foreground">{changeMeta(change)}</div>
      </div>
      <ArchMapStateBadge state={change.state} />
      {open ? (
        <button
          type="button"
          className="shrink-0 rounded-[var(--radius-sm)] border border-border px-2 py-[1px] text-[11px] text-foreground hover:bg-accent"
          title={`Open ${open.rootId}/${open.path}`}
          onClick={() => onOpen(open)}
        >
          Open
        </button>
      ) : (
        <button
          type="button"
          disabled
          className="shrink-0 rounded-[var(--radius-sm)] border border-border px-2 py-[1px] text-[11px] text-muted-foreground opacity-50"
          title={NOT_HERE}
        >
          Open
        </button>
      )}
    </li>
  )
}

function CappedRows({ changes, onOpen }: { changes: ImpactViewChange[]; onOpen(target: ImpactOpenTarget): void }) {
  const shown = changes.slice(0, ROW_CAP)
  const more = changes.length - shown.length
  return (
    <>
      <ul>
        {shown.map((change, index) => (
          <ChangeRow key={`${change.repo}\u0000${change.path}\u0000${index}`} change={change} onOpen={onOpen} />
        ))}
      </ul>
      {more > 0 && <div className="pt-1 text-[12px] text-muted-foreground">and {more} more</div>}
    </>
  )
}

function GroupHeading({ children, count }: { children: string; count: number }) {
  return (
    <h4 className="mt-3 font-mono text-[11px] font-medium uppercase tracking-[0.12em] text-muted-foreground">
      {children} <span>{count}</span>
    </h4>
  )
}

function WorkspaceGroup({ changes, onOpen }: { changes: ImpactViewChange[]; onOpen(target: ImpactOpenTarget): void }) {
  const isUncommitted = (change: ImpactViewChange) => change.source.kind === 'workspace' && change.source.uncommitted
  const committed = changes.filter((change) => !isUncommitted(change))
  const uncommitted = changes.filter(isUncommitted)
  if (committed.length === 0 || uncommitted.length === 0) return <CappedRows changes={changes} onOpen={onOpen} />
  return (
    <>
      <h5 className="mt-1 text-[11px] text-muted-foreground">Committed</h5>
      <CappedRows changes={committed} onOpen={onOpen} />
      <h5 className="mt-1 text-[11px] text-muted-foreground">Uncommitted</h5>
      <CappedRows changes={uncommitted} onOpen={onOpen} />
    </>
  )
}

export function ArchMapBoxPanel({ box, mapBox, onOpen, onClose }: ArchMapBoxPanelProps) {
  const globs = mapBox.paths.flatMap((set) => set.globs).join(', ')
  const groups = CHANGE_GROUPS.map((group): [ChangeGroup, ImpactViewChange[]] => [
    group,
    (box?.changes ?? []).filter((change) => changeGroup(change) === group),
  ]).filter(([, changes]) => changes.length > 0)

  return (
    <aside
      aria-label={`${mapBox.label} changes`}
      className="w-[340px] shrink-0 overflow-auto border-l border-border bg-card p-3"
      data-testid="arch-map-box-panel"
    >
      <header className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="font-mono text-[10px] font-medium uppercase tracking-[0.12em] text-muted-foreground">{mapBox.kind ?? 'box'}</div>
          <h3 className="font-display text-[14px] font-medium text-foreground">{mapBox.label}</h3>
          {mapBox.description && <p className="mt-1 text-[12px] text-muted-foreground">{mapBox.description}</p>}
          <div className="mt-1 font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">{globs}</div>
          {box && (
            <div className="mt-2 flex items-center gap-2">
              <ArchMapStateBadge state={box.state} />
              <span className="font-mono text-[11px] text-muted-foreground">{countLine(box.counts)}</span>
            </div>
          )}
        </div>
        <button type="button" aria-label="Close" className="text-muted-foreground hover:text-foreground" onClick={onClose}>
          <X size={14} aria-hidden="true" />
        </button>
      </header>
      {!box && <p className="mt-3 text-[12px] text-muted-foreground">No changes for these inputs.</p>}
      {groups.map(([group, changes]) => (
        <section key={group}>
          <GroupHeading count={changes.length}>{group}</GroupHeading>
          {group === 'Workspace' ? <WorkspaceGroup changes={changes} onOpen={onOpen} /> : <CappedRows changes={changes} onOpen={onOpen} />}
        </section>
      ))}
    </aside>
  )
}
