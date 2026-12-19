/**
 * The architecture map tab body (PAN-6725 FR-1, FR-2, FR-7, FR-13). Reads the
 * three PAN-6711 routes only (NFR-7): the project's map list, the shown map,
 * and the impact of the tab's inputs. The impact route is asked only when
 * there are inputs (NFR-2); with none, every box is drawn untouched.
 */
import { useEffect, useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  EMPTY_IMPACT_INPUTS,
  archMapImpactSearch,
  hasImpactInputs,
  type ArchMapListResponse,
  type ImpactInputs,
  type ImpactOpenTarget,
} from '@overdeck/contracts'
import { usePanesStore } from '../../lib/panesStore'
import type { PaneWrapperProps } from '../Stage/types'
import { ArchMapHttpError, ArchMapResponseError, archMapListQuery, fetchArchMap, fetchMapImpact } from './archMapApi'
import { ArchMapCanvas } from './ArchMapCanvas'
import { ArchMapBelow } from './ArchMapBelow'
import { ArchMapToolbar } from './ArchMapToolbar'
import { ArchMapBoxPanel } from './ArchMapBoxPanel'
import { useStageDeckActions } from '../Stage/StageDeckContext'
import { openCodePane } from '../explorer/openCodePane'

const NO_INPUTS_HINT = 'Add an issue, or pick Changed since, to see what changed.'

function statusOf(error: unknown): string {
  if (error instanceof ArchMapHttpError) return String(error.status)
  return error instanceof ArchMapResponseError ? 'unexpected response' : 'network error'
}

/** The route's own error lines for the errors the view explains (PAN-6711 D-7), else null. */
function routeErrors(error: unknown, kinds: readonly string[]): string[] | null {
  if (!(error instanceof ArchMapHttpError) || !error.body || !kinds.includes(error.body.error)) return null
  return error.body.errors ?? []
}

export function ArchMapEmptyState() {
  return (
    <div className="max-w-[640px] p-6" data-testid="arch-map-empty">
      <div className="font-mono text-[11px] font-medium uppercase tracking-[0.12em] text-muted-foreground">Architecture</div>
      <h2 className="font-display mt-1 text-[16px] font-medium text-foreground">This project has no architecture maps yet</h2>
      <p className="mt-2 text-[13px] text-muted-foreground">
        A map is a JSON file in the project&apos;s plan home at <span className="font-mono">.pan/maps/&lt;name&gt;.map.json</span>. It
        names boxes, the repo paths each box covers, and the edges between them. The dashboard shows maps once they are on the
        project&apos;s main checkout.
      </p>
      <pre className="mt-2 overflow-auto rounded-[var(--radius)] border border-border bg-card p-3 font-mono text-[12px] text-foreground">{`{
  "version": 1,
  "name": "architecture",
  "title": "My project",
  "boxes": [
    { "id": "api", "label": "API", "paths": [{ "globs": ["src/api/**"] }] }
  ]
}`}</pre>
      <p className="mt-2 text-[13px] text-muted-foreground">Check a map before you commit it:</p>
      <pre className="mt-1 rounded-[var(--radius)] border border-border bg-card p-3 font-mono text-[12px] text-foreground">
        pan map validate .pan/maps/architecture.map.json
      </pre>
    </div>
  )
}

function Message({ children }: { children: ReactNode }) {
  return <div className="p-6 text-[13px] text-muted-foreground">{children}</div>
}

function mapFile(list: ArchMapListResponse | undefined, name: string): string {
  return list?.maps.find((map) => map.name === name)?.file ?? `.pan/maps/${name}.map.json`
}

export function ArchMapPane({ pane, ctx }: PaneWrapperProps) {
  const projectKey = pane.archMapProjectKey ?? ''
  const storedName = pane.archMapName ?? null
  const inputs = pane.archMapInputs ?? EMPTY_IMPACT_INPUTS
  const [selection, setSelection] = useState<{ name: string | null; boxId: string } | null>(null)
  const deck = useStageDeckActions()

  const list = useQuery({ ...archMapListQuery(projectKey), enabled: projectKey !== '' })
  const defaultMap = list.data?.defaultMap ?? null

  // D-5: the default map is always stored as null, so it never gets two tabs.
  useEffect(() => {
    if (storedName !== null && storedName === defaultMap) {
      usePanesStore.getState().updatePane(ctx.workspaceId, pane.paneId, { archMapName: null })
    }
  }, [storedName, defaultMap, ctx.workspaceId, pane.paneId])

  const name = list.isSuccess ? (storedName ?? defaultMap) : null
  // The impact route takes the default map when map is left out.
  const impactMap = storedName !== null && storedName !== defaultMap ? storedName : null
  const wantImpact = hasImpactInputs(inputs)

  const show = useQuery({
    queryKey: ['arch-map', projectKey, name] as const,
    queryFn: () => fetchArchMap(projectKey, name ?? ''),
    enabled: name !== null,
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  })

  const impact = useQuery({
    queryKey: ['arch-map-impact', projectKey, name, archMapImpactSearch(impactMap, inputs).toString()] as const,
    queryFn: () => fetchMapImpact(projectKey, impactMap, inputs),
    enabled: name !== null && wantImpact,
    staleTime: 30_000,
    retry: false,
    refetchOnWindowFocus: false,
  })

  const selectedBoxId = selection && selection.name === name ? selection.boxId : null
  const selectBox = (boxId: string) => setSelection(selectedBoxId === boxId ? null : { name, boxId })
  const setMapName = (next: string | null) => usePanesStore.getState().updatePane(ctx.workspaceId, pane.paneId, { archMapName: next })
  const setInputs = (next: ImpactInputs) => usePanesStore.getState().updatePane(ctx.workspaceId, pane.paneId, { archMapInputs: next })
  // D-8: a file opens in a code tab beside the map; outside a Stage (a popped-out window) it opens as a plain code tab.
  const openChange = (target: ImpactOpenTarget) => {
    if (deck?.openBeside) deck.openBeside({ rootId: target.rootId, path: target.path, besidePaneId: pane.paneId })
    else openCodePane(ctx.workspaceId, { rootId: target.rootId, path: target.path })
  }

  if (!projectKey) {
    return <Message>This tab has no project. Close it and open the architecture map again from the project Home.</Message>
  }
  if (list.isPending) return <Message>Loading architecture maps…</Message>
  if (list.isError) return <Message>Couldn&apos;t load the architecture maps ({statusOf(list.error)}).</Message>
  if (list.data.maps.length === 0) return <ArchMapEmptyState />
  if (name === null) {
    const valid = list.data.maps.filter((map) => map.errors.length === 0)
    return (
      <div>
        <ArchMapEmptyState />
        <div className="flex items-center gap-2 p-6 pt-0 text-[13px] text-muted-foreground">
          No default map: pick one.
          <select
            aria-label="Architecture map"
            className="h-[26px] rounded-[var(--radius)] border border-border bg-card px-1.5 text-[12px] text-foreground"
            value=""
            onChange={(event) => setMapName(event.target.value)}
          >
            <option value="" disabled>
              Pick a map
            </option>
            {valid.map((map) => (
              <option key={map.name} value={map.name}>{`${map.title ?? map.name} (${map.name})`}</option>
            ))}
          </select>
        </div>
      </div>
    )
  }
  if (show.isPending) return <Message>Loading architecture map…</Message>
  if (show.isError) {
    const errors = routeErrors(show.error, ['map-unavailable'])
    if (!errors) return <Message>Couldn&apos;t load this architecture map ({statusOf(show.error)}).</Message>
    return (
      <div className="p-6 text-[13px]">
        <div className="font-medium text-foreground">This architecture map can&apos;t be loaded</div>
        <ul className="mt-2 list-disc pl-5 font-mono text-[12px] text-muted-foreground">
          {errors.map((line, index) => <li key={index}>{line}</li>)}
        </ul>
        <div className="mt-2 text-muted-foreground">
          Check it with <span className="font-mono">pan map validate {mapFile(list.data, name)}</span>
        </div>
      </div>
    )
  }

  const impactErrors = impact.isError ? routeErrors(impact.error, ['invalid-input', 'map-unavailable']) : null
  const impactResult = wantImpact && impact.isSuccess ? impact.data : null
  const selectedMapBox = selectedBoxId ? show.data.map.boxes.find((box) => box.id === selectedBoxId) ?? null : null

  return (
    <div className="flex h-full min-h-0 flex-col overflow-auto" data-testid="arch-map-pane">
      <ArchMapToolbar
        maps={list.data.maps}
        defaultMap={defaultMap}
        mapName={name}
        inputs={inputs}
        onMapChange={setMapName}
        onInputsChange={setInputs}
      />
      {!wantImpact && <div className="px-3 pt-3 text-[12px] text-muted-foreground">{NO_INPUTS_HINT}</div>}
      {wantImpact && impact.isError && (
        <div role="alert" className="mx-3 mt-3 rounded-[var(--radius)] border border-border bg-card p-3 text-[12px] text-foreground">
          {impactErrors ? (
            <ul className="list-disc pl-5">
              {impactErrors.map((line, index) => <li key={index}>{line}</li>)}
            </ul>
          ) : (
            <>Couldn&apos;t compute the impact ({statusOf(impact.error)})</>
          )}
        </div>
      )}
      {wantImpact && impact.isPending && <div className="px-3 pt-3 text-[12px] text-muted-foreground">Computing the impact…</div>}
      <div className="flex min-h-[420px] flex-1">
        <div className="relative min-w-0 flex-1">
          <ArchMapCanvas
            map={show.data.map}
            impact={impactResult ? impactResult.boxes : null}
            selectedBoxId={selectedBoxId}
            onSelectBox={selectBox}
          />
        </div>
        {selectedMapBox && (
          <ArchMapBoxPanel
            box={impactResult?.boxes.find((box) => box.boxId === selectedMapBox.id) ?? null}
            mapBox={selectedMapBox}
            onOpen={openChange}
            onClose={() => setSelection(null)}
          />
        )}
      </div>
      <ArchMapBelow impact={impactResult} />
    </div>
  )
}
