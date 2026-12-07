import type { BrowserStreamInput, BrowserViewerOutput } from '@overdeck/contracts'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { success: vi.fn() }) }))

import type { BrowserStreamControl } from '../../../../../../lib/browserStream'
import { BrowserCredentialLayer } from '../BrowserCredentialLayer'
import { BrowserPasswordKeyButton } from '../BrowserPasswordKeyButton'
import { BrowserCredentialsContext, useBrowserCredentials } from '../useBrowserCredentials'

// PAN-6046 (PRD WI-16, SPEC pane.password-save): the save card and the omnibox key icon.

const control = (controller: BrowserStreamControl['controller']): BrowserStreamControl => ({
  type: 'control',
  canOperate: true,
  controller,
  agent: null,
  generation: 1,
})

const PROMPT = {
  promptId: 'p1',
  origin: 'https://a.test',
  username: 'ada',
  mode: 'save' as const,
  profileName: 'Default',
  expiresAt: '2026-12-07T10:05:00.000Z',
}

let push: (output: BrowserViewerOutput) => void
let sent: BrowserStreamInput[]

function Harness({ controller }: { readonly controller: BrowserStreamControl['controller'] }) {
  const credentials = useBrowserCredentials({
    send: (input) => {
      sent.push(input)
      return true
    },
    control: control(controller),
    tabId: 't1',
  })
  push = credentials.onOutput
  return (
    <BrowserCredentialsContext.Provider value={credentials}>
      <BrowserPasswordKeyButton />
      <BrowserCredentialLayer credentials={credentials} />
    </BrowserCredentialsContext.Provider>
  )
}

beforeEach(() => {
  sent = []
})

const offer = () => act(() => push({ type: 'passwordSavePrompt', prompt: PROMPT }))

describe('save-password prompt', () => {
  it('shows the card titled with the origin to the controller', () => {
    render(<Harness controller="you" />)
    offer()
    expect(screen.getByRole('dialog', { name: 'Save password for https://a.test?' })).toBeTruthy()
    expect(screen.getByText('Saved in the Default profile on this machine.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Save password for https://a.test' })).toBeNull()
  })

  it('Not now hides the card and shows the key icon, which reopens it', () => {
    render(<Harness controller="you" />)
    offer()
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(sent).toEqual([{ type: 'passwordSaveAnswer', promptId: 'p1', action: 'dismiss' }])
    fireEvent.click(screen.getByRole('button', { name: 'Save password for https://a.test' }))
    expect(screen.getByRole('dialog', { name: 'Save password for https://a.test?' })).toBeTruthy()
  })

  it('Escape is Not now', () => {
    render(<Harness controller="you" />)
    offer()
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(sent).toEqual([{ type: 'passwordSaveAnswer', promptId: 'p1', action: 'dismiss' }])
  })

  it('Save sends the edited username and closes the card', () => {
    render(<Harness controller="you" />)
    offer()
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'ada.l' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(sent).toEqual([{ type: 'passwordSaveAnswer', promptId: 'p1', action: 'save', username: 'ada.l' }])
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Save password for https://a.test' })).toBeNull()
  })

  it('Never sends never', () => {
    render(<Harness controller="you" />)
    offer()
    fireEvent.click(screen.getByRole('button', { name: 'Never' }))
    expect(sent).toEqual([{ type: 'passwordSaveAnswer', promptId: 'p1', action: 'never' }])
  })

  it('shows a viewer that does not control the tab the key icon only', () => {
    render(<Harness controller="agent" />)
    offer()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('button', { name: 'Save password for https://a.test' })).toBeTruthy()
  })

  it('withdraws everything when the server closes the offer', () => {
    render(<Harness controller="you" />)
    offer()
    act(() => push({ type: 'passwordSavePrompt', prompt: null }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByRole('button', { name: /Save password/ })).toBeNull()
  })
})
