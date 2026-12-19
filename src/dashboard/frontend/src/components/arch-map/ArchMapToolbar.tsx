/**
 * The architecture map toolbar (PAN-6725 FR-4): the map picker, one removable
 * chip per input, the Add issue field, the Changed since presets and the
 * legend. It only reports changes; ArchMapPane stores them on the tab.
 */
import { useState, type KeyboardEvent } from 'react'
import { X } from 'lucide-react'
import type { ArchMapSummary, ImpactInputs } from '@overdeck/contracts'
import { STATE_WORDS, type BoxViewState } from './archMapStates'
import './archMap.css'

export interface ArchMapToolbarProps {
  maps: ArchMapSummary[]
  defaultMap: string | null
  /** The resolved map name shown. */
  mapName: string
  inputs: ImpactInputs
  /** null when the picked map is defaultMap (D-5). */
  onMapChange(name: string | null): void
  onInputsChange(next: ImpactInputs): void
}

const SINCE_PRESETS = ['24h', '7d', '30d', '90d'] as const
const ISSUE_ID = /^[A-Za-z][A-Za-z0-9]*-\d+$/
/** The impact route's issue cap (PAN-6711 NFR-3). */
const MAX_ISSUES = 10
const LEGEND: BoxViewState[] = ['made', 'in_progress', 'proposed', 'untouched']

interface Chip {
  key: string
  text: string
  value: string
  remove(inputs: ImpactInputs): ImpactInputs
}

function chipsFor(inputs: ImpactInputs): Chip[] {
  const without = (values: string[], value: string) => values.filter((v) => v !== value)
  return [
    ...inputs.issues.map((value) => ({ key: `issue:${value}`, text: `issue ${value}`, value, remove: (i: ImpactInputs) => ({ ...i, issues: without(i.issues, value) }) })),
    ...inputs.plans.map((value) => ({ key: `plan:${value}`, text: `plan ${value}`, value, remove: (i: ImpactInputs) => ({ ...i, plans: without(i.plans, value) }) })),
    ...inputs.ranges.map((value) => ({ key: `range:${value}`, text: `range ${value}`, value, remove: (i: ImpactInputs) => ({ ...i, ranges: without(i.ranges, value) }) })),
    ...(inputs.repo ? [{ key: 'repo', text: `repo ${inputs.repo}`, value: inputs.repo, remove: (i: ImpactInputs) => ({ ...i, repo: null }) }] : []),
    ...(inputs.since && !(SINCE_PRESETS as readonly string[]).includes(inputs.since)
      ? [{ key: 'since', text: `since ${inputs.since}`, value: inputs.since, remove: (i: ImpactInputs) => ({ ...i, since: null }) }]
      : []),
  ]
}

const CHIP = 'inline-flex h-[26px] items-center gap-1.5 whitespace-nowrap rounded-[var(--radius)] border border-border bg-card px-2 text-[12px] text-foreground'
const SEG_BUTTON = 'border-l border-border px-2.5 py-[3px] text-[12px] text-muted-foreground first:border-l-0 aria-pressed:bg-background aria-pressed:font-medium aria-pressed:text-foreground'

export function ArchMapToolbar({ maps, defaultMap, mapName, inputs, onMapChange, onInputsChange }: ArchMapToolbarProps) {
  const [draft, setDraft] = useState('')
  const [draftError, setDraftError] = useState(false)
  const validMaps = maps.filter((map) => map.errors.length === 0)
  const atIssueCap = inputs.issues.length >= MAX_ISSUES

  const addIssue = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter') return
    event.preventDefault()
    const value = draft.trim()
    if (!ISSUE_ID.test(value)) {
      setDraftError(true)
      return
    }
    const id = value.toUpperCase()
    if (!inputs.issues.includes(id)) onInputsChange({ ...inputs, issues: [...inputs.issues, id] })
    setDraft('')
    setDraftError(false)
  }

  return (
    <div className="arch-map-root flex flex-wrap items-center gap-2 border-b border-border px-3 py-2 text-[12px]" data-testid="arch-map-toolbar">
      {validMaps.length >= 2 && (
        <select
          aria-label="Architecture map"
          className="h-[26px] rounded-[var(--radius)] border border-border bg-card px-1.5 text-[12px] text-foreground"
          value={mapName}
          onChange={(event) => onMapChange(event.target.value === defaultMap ? null : event.target.value)}
        >
          {validMaps.map((map) => (
            <option key={map.name} value={map.name}>
              {`${map.title ?? map.name} (${map.name})`}
            </option>
          ))}
        </select>
      )}
      {chipsFor(inputs).map((chip) => (
        <span key={chip.key} className={CHIP}>
          <span className="font-mono">{chip.text}</span>
          <button
            type="button"
            aria-label={`Remove ${chip.value}`}
            className="leading-none text-muted-foreground hover:text-foreground"
            onClick={() => onInputsChange(chip.remove(inputs))}
          >
            <X size={12} aria-hidden="true" />
          </button>
        </span>
      ))}
      <span className="inline-flex flex-col">
        <input
          aria-label="Add issue"
          placeholder="Add issue"
          disabled={atIssueCap}
          value={draft}
          onChange={(event) => {
            setDraft(event.target.value)
            setDraftError(false)
          }}
          onKeyDown={addIssue}
          className="h-[26px] w-[108px] rounded-[var(--radius)] border border-dashed border-border bg-transparent px-2 font-mono text-[12px] text-foreground outline-none disabled:opacity-50"
        />
        {draftError && <span className="text-[11px] text-muted-foreground">Not an issue id</span>}
      </span>
      <span className="text-muted-foreground">Changed since</span>
      <span className="inline-flex overflow-hidden rounded-[var(--radius)] border border-border" role="group" aria-label="Changed since">
        <button type="button" aria-pressed={inputs.since === null} className={SEG_BUTTON} onClick={() => onInputsChange({ ...inputs, since: null })}>
          Off
        </button>
        {SINCE_PRESETS.map((preset) => (
          <button
            key={preset}
            type="button"
            aria-pressed={inputs.since === preset}
            className={SEG_BUTTON}
            onClick={() => onInputsChange({ ...inputs, since: preset })}
          >
            {preset}
          </button>
        ))}
      </span>
      <span className="ml-auto flex items-center gap-3 text-muted-foreground" aria-label="Legend">
        {LEGEND.map((state) => (
          <span key={state} className="inline-flex items-center gap-1.5">
            <span className="arch-map-swatch arch-map-state" data-state={state} aria-hidden="true" />
            {STATE_WORDS[state]}
          </span>
        ))}
      </span>
    </div>
  )
}
