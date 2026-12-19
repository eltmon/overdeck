import { describe, it, expect, beforeEach } from 'vitest'
import { EMPTY_IMPACT_INPUTS } from '@overdeck/contracts'
import { usePanesStore, selectPanesForWorkspace, selectActivePaneId } from '../panesStore'
import { archMapPaneSpec } from '../../components/arch-map/archMapPaneSpec'

const WS = 'overdeck'

const panes = () => selectPanesForWorkspace(WS)(usePanesStore.getState())
const archPanes = () => panes().filter((p) => p.paneType === 'arch-map')
const activeId = () => selectActivePaneId(WS)(usePanesStore.getState())

beforeEach(() => {
  localStorage.clear()
  usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} })
  usePanesStore.getState().ensureHome(WS)
})

describe('addPane — architecture map panes key on (project, map) (PAN-6725 D-5)', () => {
  it('keeps one tab and focuses it when the same project and map open twice', () => {
    const { addPane, setActivePane } = usePanesStore.getState()
    const first = addPane(WS, archMapPaneSpec({ projectKey: 'ovd', mapName: null }))
    setActivePane(WS, panes()[0].paneId)
    const second = addPane(WS, archMapPaneSpec({ projectKey: 'ovd', mapName: null }))
    expect(second).toBe(first)
    expect(archPanes()).toHaveLength(1)
    expect(activeId()).toBe(first)
  })

  it('treats an undefined map name as the default map (null)', () => {
    const { addPane } = usePanesStore.getState()
    const first = addPane(WS, archMapPaneSpec({ projectKey: 'ovd', mapName: null }))
    const second = addPane(WS, { paneType: 'arch-map', label: 'Architecture map', archMapProjectKey: 'ovd' })
    expect(second).toBe(first)
    expect(archPanes()).toHaveLength(1)
  })

  it('adds a second tab for a different map of the same project', () => {
    const { addPane } = usePanesStore.getState()
    const a = addPane(WS, archMapPaneSpec({ projectKey: 'ovd', mapName: null }))
    const b = addPane(WS, archMapPaneSpec({ projectKey: 'ovd', mapName: 'pipeline' }))
    expect(b).not.toBe(a)
    expect(archPanes()).toHaveLength(2)
  })

  it('replaces the inputs when the spec carries them and keeps them when it does not', () => {
    const { addPane } = usePanesStore.getState()
    const id = addPane(WS, archMapPaneSpec({ projectKey: 'ovd', mapName: null, inputs: { ...EMPTY_IMPACT_INPUTS, issues: ['PAN-1'] } }))
    addPane(WS, archMapPaneSpec({ projectKey: 'ovd', mapName: null, inputs: { ...EMPTY_IMPACT_INPUTS, issues: ['PAN-2'] } }))
    expect(archPanes().find((p) => p.paneId === id)?.archMapInputs?.issues).toEqual(['PAN-2'])
    addPane(WS, archMapPaneSpec({ projectKey: 'ovd', mapName: null }))
    expect(archPanes()).toHaveLength(1)
    expect(archPanes()[0].archMapInputs?.issues).toEqual(['PAN-2'])
  })
})
