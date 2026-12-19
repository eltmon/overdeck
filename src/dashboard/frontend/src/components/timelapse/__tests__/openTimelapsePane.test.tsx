/** PAN-6669 WI-13: the timelapse Stage tab — open/focus by target, and a tab without a target. */
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { selectPanesForWorkspace, usePanesStore, type WorkspacePane } from '../../../lib/panesStore'
import { openTimelapsePane } from '../openTimelapsePane'
import { TimelapsePane } from '../TimelapsePane'
import { renderPane } from '../../Stage/renderPane'

const DECK = 'Alpha'

const timelapsePanes = () => selectPanesForWorkspace(DECK)(usePanesStore.getState()).filter((p) => p.paneType === 'timelapse')

beforeEach(() => {
  localStorage.clear()
  usePanesStore.setState({ panesByWorkspace: {}, activePaneByWorkspace: {} })
  usePanesStore.getState().ensureHome(DECK)
})
afterEach(() => cleanup())

describe('openTimelapsePane', () => {
  it('focuses the existing tab when the same target opens twice', () => {
    const first = openTimelapsePane(DECK, { kind: 'project', projectKey: 'alpha' }, 'project:alpha', 'Timelapse')
    const second = openTimelapsePane(DECK, { kind: 'project', projectKey: 'alpha' }, 'project:alpha', 'Timelapse')
    expect(second).toBe(first)
    expect(timelapsePanes()).toHaveLength(1)
  })

  it('adds a second tab for another target and keeps its label and root', () => {
    openTimelapsePane(DECK, { kind: 'project', projectKey: 'alpha' }, 'project:alpha', 'Timelapse')
    const id = openTimelapsePane(DECK, { kind: 'workspace', workspaceId: 'ws-1' }, 'issue:PAN-7', 'Timelapse · feature-pan-7')
    expect(timelapsePanes()).toHaveLength(2)
    expect(timelapsePanes().find((p) => p.paneId === id)).toMatchObject({
      label: 'Timelapse · feature-pan-7',
      timelapseKind: 'workspace',
      timelapseId: 'ws-1',
      timelapseRootId: 'issue:PAN-7',
    })
  })
})

describe('renderPane', () => {
  it('dispatches a timelapse pane to its slot, not the not-implemented fallback', () => {
    const pane: WorkspacePane = { paneId: 'p1', paneType: 'timelapse', label: 'Timelapse', createdAt: 0 }
    render(<>{renderPane(pane, { workspaceId: DECK, openPane: () => {} })}</>)
    expect(screen.getByText('Loading timelapse…')).toBeTruthy()
    expect(screen.queryByText(/is not implemented yet/)).toBeNull()
  })
})

describe('TimelapsePane', () => {
  it('says a tab without a target must be opened again', () => {
    const pane: WorkspacePane = { paneId: 'p1', paneType: 'timelapse', label: 'Timelapse', createdAt: 0 }
    render(<TimelapsePane pane={pane} ctx={{ workspaceId: DECK, openPane: () => {} }} />)
    expect(screen.getByText('This timelapse tab has no target. Open it again from the project Home.')).toBeTruthy()
  })
})
