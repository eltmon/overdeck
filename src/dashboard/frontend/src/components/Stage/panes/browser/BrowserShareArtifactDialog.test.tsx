import { render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('sonner', () => ({ toast: vi.fn() }))
vi.mock('../../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'csrf-test' })),
}))

import { BrowserShareArtifactDialog, SHARE_INVALID_HEADING } from './BrowserShareArtifactDialog'

// PAN-6052 (P16) WI-B8: the Share as artifact dialog (D-14). fetch is stubbed.

let answer: { status: number; body: unknown }
let calls: string[]

beforeEach(() => {
  calls = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push(`${init.method ?? 'GET'} ${url}`)
      return new Response(JSON.stringify(answer.body), { status: answer.status })
    }),
  )
})

afterEach(() => vi.unstubAllGlobals())

const open = () => render(<BrowserShareArtifactDialog tabId="tab-1" name="index.html" onClose={() => undefined} />)

describe('BrowserShareArtifactDialog', () => {
  it('shows the artifact link with Copy link and Open', async () => {
    answer = { status: 200, body: { slug: 'k3p9m2qr', url: 'https://overdeck.localhost/s/k3p9m2qr', created: true } }
    open()
    expect(await screen.findByText('https://overdeck.localhost/s/k3p9m2qr')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Open' })).toBeInTheDocument()
    expect(calls).toEqual(['POST /api/browser/tabs/tab-1/share-artifact'])
    expect(document.body.textContent?.toLowerCase()).not.toContain('public')
  })

  it("lists each finding's message for a page the validator refuses", async () => {
    answer = {
      status: 422,
      body: {
        error: 'artifact_invalid',
        message: "This file can't be shared as an artifact. Fix the problems listed, then try again.",
        findings: [
          { code: 'forbidden_asset_url', message: 'style.css is a relative asset; inline it.' },
          { code: 'external_script', message: 'Scripts must be inline.' },
        ],
      },
    }
    open()
    expect(await screen.findByText(SHARE_INVALID_HEADING)).toBeInTheDocument()
    expect(screen.getByText('style.css is a relative asset; inline it.')).toBeInTheDocument()
    expect(screen.getByText('Scripts must be inline.')).toBeInTheDocument()
    expect(document.body.textContent?.toLowerCase()).not.toContain('public')
  })

  it("shows the route's message for other refusals", async () => {
    answer = { status: 409, body: { error: 'not_a_document', message: 'Share as artifact works on local HTML files opened in the browser.' } }
    open()
    expect(await screen.findByText('Share as artifact works on local HTML files opened in the browser.')).toBeInTheDocument()
  })
})
