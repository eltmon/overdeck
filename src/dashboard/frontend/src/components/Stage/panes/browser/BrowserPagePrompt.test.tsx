import type { BrowserStreamDialog, BrowserStreamInput } from '@overdeck/contracts'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { BrowserStreamControl } from '../../../../lib/browserStream'
import { BrowserPagePrompt, type BrowserPagePromptProps } from './BrowserPagePrompt'

// PAN-6038 (WI-17): page prompts drawn for the controlling viewer.

vi.mock('../../../../lib/wsTransport', () => ({
  ensureDashboardSession: vi.fn(async () => {}),
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'csrf' })),
}))

const control = (dialog: BrowserStreamDialog | null, controller: BrowserStreamControl['controller'] = 'you'): BrowserStreamControl => ({
  type: 'control',
  canOperate: true,
  controller,
  agent: null,
  generation: 1,
  dialog,
})

let sent: BrowserStreamInput[]
let uploads: Array<{ url: string; files: string[]; headers: Record<string, string> }>

beforeEach(() => {
  sent = []
  uploads = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      const body = init.body as FormData
      uploads.push({ url, files: body.getAll('file').map((file) => (file as File).name), headers: init.headers as Record<string, string> })
      return new Response(null, { status: 204 })
    }),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const renderPrompt = (props: Partial<BrowserPagePromptProps>) =>
  render(
    <BrowserPagePrompt
      tabId="tab-1"
      control={control(null)}
      fileChooser={null}
      externalApp={null}
      send={(input) => (sent.push(input), true)}
      onFileChooserDone={vi.fn()}
      onExternalAppDone={vi.fn()}
      {...props}
    />,
  )

describe('BrowserPagePrompt', () => {
  it('shows a confirm as "<origin> says" with Cancel and OK, and OK accepts', () => {
    renderPrompt({ control: control({ type: 'confirm', message: 'Delete order 1042?', defaultValue: '', origin: 'https://shop.test' }) })
    expect(screen.getByRole('dialog', { name: 'shop.test says' })).toHaveTextContent('Delete order 1042?')
    expect(screen.getByText('Overdeck draws this for the page; the page is waiting for your answer.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getByRole('button', { name: 'OK' }))
    expect(sent).toEqual([
      { type: 'dialog', accept: false },
      { type: 'dialog', accept: true },
    ])
  })

  it('sends the typed answer of a prompt, and Escape cancels', () => {
    renderPrompt({ control: control({ type: 'prompt', message: 'Your name?', defaultValue: 'Ada', origin: '' }) })
    expect(screen.getByRole('dialog', { name: 'This page says' })).toBeTruthy()
    const answer = screen.getByRole('textbox', { name: 'Answer' })
    expect(answer).toHaveValue('Ada')
    fireEvent.change(answer, { target: { value: 'Grace' } })
    fireEvent.keyDown(answer, { key: 'Enter' })
    fireEvent.keyDown(answer, { key: 'Escape' })
    expect(sent).toEqual([
      { type: 'dialog', accept: true, promptText: 'Grace' },
      { type: 'dialog', accept: false },
    ])
  })

  it('shows an alert with OK only and beforeunload as Leave or Stay', () => {
    const { rerender } = renderPrompt({ control: control({ type: 'alert', message: 'Saved.', defaultValue: '', origin: 'https://shop.test' }) })
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
    rerender(
      <BrowserPagePrompt
        tabId="tab-1"
        control={control({ type: 'beforeunload', message: '', defaultValue: '', origin: 'https://shop.test' })}
        fileChooser={null}
        externalApp={null}
        send={(input) => (sent.push(input), true)}
        onFileChooserDone={vi.fn()}
        onExternalAppDone={vi.fn()}
      />,
    )
    expect(screen.getByText('Changes you made may not be saved.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Stay' }))
    fireEvent.click(screen.getByRole('button', { name: 'Leave' }))
    expect(sent).toEqual([
      { type: 'dialog', accept: false },
      { type: 'dialog', accept: true },
    ])
  })

  it('sends HTTP sign-in credentials with the challenge id and clears the password', () => {
    renderPrompt({
      control: control({ type: 'auth', message: 'https://shop.test asks you to sign in. It says: staging', defaultValue: '', origin: 'https://shop.test', authChallengeId: 'auth-1' }),
    })
    expect(screen.getByRole('dialog', { name: 'shop.test asks you to sign in' })).toBeTruthy()
    expect(screen.getByText('The site uses HTTP sign-in. The answer goes to this tab only.')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'ada' } })
    const password = screen.getByLabelText('Password')
    expect(password).toHaveAttribute('type', 'password')
    fireEvent.change(password, { target: { value: 'hunter2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    expect(sent).toEqual([{ type: 'dialog', accept: true, authChallengeId: 'auth-1', username: 'ada', password: 'hunter2' }])
    expect(password).toHaveValue('')
  })

  it('uploads the chosen file to the chooser route with the CSRF header, and Cancel posts an empty form', async () => {
    const onFileChooserDone = vi.fn()
    const { rerender } = renderPrompt({ fileChooser: { id: 'chooser-1', multiple: false, accept: '.txt' }, onFileChooserDone })
    expect(screen.getByRole('dialog', { name: 'The page asks for a file' })).toBeTruthy()
    const input = screen.getByLabelText('File for the page') as HTMLInputElement
    expect(input).toHaveAttribute('accept', '.txt')
    fireEvent.change(input, { target: { files: [new File(['hi'], 'notes.txt', { type: 'text/plain' })] } })
    await waitFor(() => expect(uploads).toHaveLength(1))
    expect(uploads[0]).toMatchObject({ url: '/api/browser/tabs/tab-1/file-chooser/chooser-1', files: ['notes.txt'], headers: { 'x-overdeck-csrf-token': 'csrf' } })
    expect(uploads[0]!.headers['Content-Type']).toBeUndefined()
    expect(onFileChooserDone).toHaveBeenCalled()
    rerender(
      <BrowserPagePrompt
        tabId="tab-1"
        control={control(null)}
        fileChooser={{ id: 'chooser-2', multiple: true, accept: '' }}
        externalApp={null}
        send={(item) => (sent.push(item), true)}
        onFileChooserDone={vi.fn()}
        onExternalAppDone={vi.fn()}
      />,
    )
    expect(screen.getByRole('button', { name: 'Choose files…' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(uploads).toHaveLength(2))
    expect(uploads[1]).toMatchObject({ url: '/api/browser/tabs/tab-1/file-chooser/chooser-2', files: [] })
  })

  it('opens an external-app link on this device and tells the page', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    renderPrompt({ externalApp: { id: 'app-1', url: 'mailto:ada@example.com', scheme: 'mailto', origin: 'https://shop.test' } })
    expect(screen.getByRole('dialog', { name: 'This page wants to open a mailto link' })).toHaveTextContent('mailto:ada@example.com')
    fireEvent.click(screen.getByRole('button', { name: 'Open' }))
    expect(open).toHaveBeenCalledWith('mailto:ada@example.com', '_blank', 'noopener')
    expect(sent).toEqual([{ type: 'externalApp', id: 'app-1', open: true }])
  })

  it('tells a watcher the page is waiting for the controlling viewer', () => {
    renderPrompt({ control: control({ type: 'confirm', message: 'Delete?', defaultValue: '', origin: 'https://shop.test' }, 'another-viewer') })
    expect(screen.getByRole('status')).toHaveTextContent('The page is waiting for the controlling viewer.')
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
