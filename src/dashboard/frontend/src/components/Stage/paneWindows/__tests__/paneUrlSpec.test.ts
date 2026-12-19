import { describe, expect, it } from 'vitest'
import type { PaneSpec } from '../../../../lib/panesStore'
import { decodePaneSpec, encodePaneSpec, restorablePaneSpec } from '../paneUrlSpec'

const CODE = {
  paneType: 'code',
  label: 'overview.md',
  explorerRootId: 'project:proj',
  explorerPath: 'wiki/overview.md',
  explorerView: 'preview',
  explorerRevealSlug: 'intro',
} as PaneSpec

const WIKI = {
  paneType: 'wiki',
  label: 'Knowledge',
  wikiRootId: 'project:proj',
  wikiBasePath: 'knowledge',
  wikiKind: 'okf',
  wikiPath: 'concepts/a.md',
  wikiBundle: true,
} as PaneSpec

function roundTrip(spec: PaneSpec): PaneSpec | null {
  return decodePaneSpec(encodePaneSpec(spec))
}

describe('paneUrlSpec (PAN-6404 D9)', () => {
  it('a code spec round-trips', () => {
    expect(roundTrip(CODE)).toEqual(CODE)
  })

  it('a wiki spec round-trips', () => {
    expect(roundTrip(WIKI)).toEqual(WIKI)
  })

  it('home, issue and pipeline agent specs round-trip', () => {
    const home = { paneType: 'home', label: 'Home' } as PaneSpec
    const issue = { paneType: 'issue', label: 'PAN-1', issueId: 'PAN-1' } as PaneSpec
    const agent = { paneType: 'agent', label: 'Work', agentId: 's1', issueId: 'PAN-1' } as PaneSpec
    expect([home, issue, agent].map(roundTrip)).toEqual([home, issue, agent])
  })

  it('browser and terminal specs are refused', () => {
    expect(decodePaneSpec(JSON.stringify({ paneType: 'browser', label: 'Browser', browserInitialUrl: 'https://example.com' }))).toBeNull()
    expect(decodePaneSpec(JSON.stringify({ paneType: 'terminal', label: 'Terminal', terminalId: 't1' }))).toBeNull()
    expect(encodePaneSpec({ paneType: 'browser', label: 'Browser' } as PaneSpec)).toBeNull()
  })

  it('conversationId, viewMode and browser fields are dropped', () => {
    const spec = restorablePaneSpec({ ...CODE, conversationId: 'conv-a', viewMode: 'terminal', browserOwner: { kind: 'floating' }, browserInitialUrl: 'https://x' })
    expect(spec).toEqual(CODE)
    for (const key of ['conversationId', 'viewMode', 'browserOwner', 'browserInitialUrl']) expect(spec).not.toHaveProperty(key)
  })

  it('an object value is dropped', () => {
    const spec = restorablePaneSpec({ ...CODE, explorerPath: { toString: 'x' }, issueId: ['PAN-1'] })
    expect(spec).not.toHaveProperty('explorerPath')
    expect(spec).not.toHaveProperty('issueId')
    expect(spec).toMatchObject({ paneType: 'code', label: 'overview.md' })
  })

  it('an over-long string refuses the spec', () => {
    expect(restorablePaneSpec({ ...CODE, label: 'x'.repeat(2001) })).toBeNull()
    expect(restorablePaneSpec({ ...CODE, explorerPath: 'x'.repeat(2001) })).toBeNull()
    expect(restorablePaneSpec({ ...CODE, label: 'x'.repeat(2000) })).not.toBeNull()
  })

  it('an agent spec with no agentId is refused, and so is an issue spec with no issueId', () => {
    expect(restorablePaneSpec({ paneType: 'agent', label: 'Work' })).toBeNull()
    expect(restorablePaneSpec({ paneType: 'agent', label: 'Chat', conversationId: 'conv-a' })).toBeNull()
    expect(restorablePaneSpec({ paneType: 'issue', label: 'PAN-1' })).toBeNull()
    expect(restorablePaneSpec({ paneType: 'plan', label: 'Plan' })).toBeNull()
  })

  it('a spec without a string label or a known type is refused', () => {
    expect(restorablePaneSpec({ paneType: 'code' })).toBeNull()
    expect(restorablePaneSpec({ paneType: 'nope', label: 'x' })).toBeNull()
    expect(restorablePaneSpec([CODE])).toBeNull()
    expect(restorablePaneSpec(null)).toBeNull()
  })

  it('isPermanent is never taken from a URL', () => {
    expect(restorablePaneSpec({ paneType: 'issue', label: 'PAN-1', issueId: 'PAN-1', isPermanent: true })).toEqual({
      paneType: 'issue',
      label: 'PAN-1',
      issueId: 'PAN-1',
    })
    expect(restorablePaneSpec({ paneType: 'home', label: 'Home', isPermanent: true })).not.toHaveProperty('isPermanent')
  })

  it('each field must have its own type: strings, the wikiBundle boolean and the enum values', () => {
    expect(restorablePaneSpec({ paneType: 'issue', label: 'x', issueId: true })).toBeNull()
    expect(restorablePaneSpec({ paneType: 'agent', label: 'x', agentId: 7 })).toBeNull()
    const spec = restorablePaneSpec({ ...CODE, explorerView: 'raw', explorerPath: 42, wikiBundle: 'true' })
    expect(spec).not.toHaveProperty('explorerView')
    expect(spec).not.toHaveProperty('explorerPath')
    expect(spec).not.toHaveProperty('wikiBundle')
    expect(restorablePaneSpec({ ...WIKI, wikiKind: 'other' })).not.toHaveProperty('wikiKind')
  })

  it('a commit tab round-trips with its explorerRef preserved (PAN-6706)', () => {
    const atCommit = { ...CODE, explorerRef: 'a'.repeat(40) } as PaneSpec
    expect(roundTrip(atCommit)).toEqual(atCommit)
  })

  it('refuses the whole spec when explorerRef is not a full commit id', () => {
    expect(decodePaneSpec(JSON.stringify({ ...CODE, explorerRef: 'main' }))).toBeNull()
  })

  it('a spec without explorerRef decodes with no explorerRef key added', () => {
    const decoded = roundTrip(CODE)
    expect(decoded).not.toHaveProperty('explorerRef')
  })

  it('bad JSON gives null', () => {
    expect(decodePaneSpec('not json')).toBeNull()
    expect(decodePaneSpec(null)).toBeNull()
    expect(decodePaneSpec('')).toBeNull()
    expect(decodePaneSpec('"code"')).toBeNull()
  })
})
