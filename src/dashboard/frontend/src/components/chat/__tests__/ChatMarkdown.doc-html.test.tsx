import { render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// PAN-5430: a located preview sanitises and renders raw HTML; chat markdown
// (no docLocation) must keep printing it as literal text, unchanged.
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('../../../lib/wsTransport', () => ({ getTransport: () => ({ request: vi.fn(), resolveFilePathExists: vi.fn() }) }))

const rpc = vi.hoisted(() => ({ listDir: vi.fn() }))
const mermaid = vi.hoisted(() => ({ render: vi.fn(async () => '<svg xmlns="http://www.w3.org/2000/svg"></svg>') }))
vi.mock('../../explorer/viewers/mermaid/renderMermaid', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../explorer/viewers/mermaid/renderMermaid')>()),
  renderMermaid: mermaid.render,
}))
vi.mock('../../explorer/explorer-rpc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../explorer/explorer-rpc')>()),
  listDir: rpc.listDir,
}))

import { ChatMarkdown } from '../ChatMarkdown'
import { clearDocLinkTargetCache } from '../docLinkTargets'
import { StageDeckProvider, type StageDeckContextValue } from '../../Stage/StageDeckContext'

function renderMarkdown(children: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}>{children}</QueryClientProvider>)
}

function deckValue(): StageDeckContextValue {
  return {
    deckKey: 'p',
    openOrFocusEditorPane: vi.fn(),
    openOrFocusAgentPane: vi.fn(),
    openBeside: vi.fn(),
    openDock: vi.fn(),
  }
}

const README_LOGO_BLOCK = [
  '<div align="center">',
  '',
  '<picture>',
  '  <source media="(prefers-color-scheme: dark)" srcset="logo/overdeck-dark.svg">',
  '  <img src="logo/overdeck-light.svg" alt="Overdeck" width="300">',
  '</picture>',
  '',
  '**The IDE for the agent era**',
  '',
  '</div>',
  '',
].join('\n')

beforeEach(() => {
  rpc.listDir.mockReset()
  clearDocLinkTargetCache()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('ChatMarkdown raw HTML (PAN-5430)', () => {
  it('chat markdown prints raw HTML as text, unchanged', () => {
    renderMarkdown(<ChatMarkdown text={README_LOGO_BLOCK} cwd={undefined} />)

    const text = document.body.textContent ?? ''
    expect(text).toContain('<div align="center">')
    expect(text).toContain('<picture>')
    expect(document.querySelector('picture, source')).toBeNull()
  })

  it('chat markdown never parses a script tag', () => {
    renderMarkdown(<ChatMarkdown text="<script>alert(1)</script>" cwd={undefined} />)

    expect(document.querySelector('script')).toBeNull()
    expect(document.body.textContent ?? '').toContain('<script>alert(1)</script>')
  })

  it('located ChatMarkdown still renders a fenced block through CodeBlock', () => {
    renderMarkdown(
      <StageDeckProvider value={deckValue()}>
        <ChatMarkdown text={'```ts\nconst a = 1;\n```'} cwd={undefined} docLocation={{ rootId: 'r', path: 'a.md' }} />
      </StageDeckProvider>,
    )

    expect(screen.getByTitle('Copy code')).toBeInTheDocument()
  })

  it('a mermaid fence in a located preview renders the mermaid block', async () => {
    renderMarkdown(
      <StageDeckProvider value={deckValue()}>
        <ChatMarkdown text={'```mermaid\ngraph TD\n  A --> B\n```'} cwd={undefined} docLocation={{ rootId: 'r', path: 'a.md' }} />
      </StageDeckProvider>,
    )

    expect(await screen.findByTestId('mermaid-block')).toBeInTheDocument()
    expect(mermaid.render).toHaveBeenCalledWith(expect.any(String), 'graph TD\n  A --> B', expect.any(String))
  })

  it('a mermaid fence without docLocation renders as code', () => {
    renderMarkdown(<ChatMarkdown text={'```mermaid\ngraph TD\n  A --> B\n```'} cwd={undefined} />)

    expect(screen.getByTitle('Copy code')).toBeInTheDocument()
    expect(screen.queryByTestId('mermaid-block')).toBeNull()
  })
})
