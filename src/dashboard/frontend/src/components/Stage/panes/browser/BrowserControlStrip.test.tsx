import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { BrowserStreamControl } from '../../../../lib/browserStream'
import { BrowserAgentStrip, BrowserControlStrip } from './BrowserControlStrip'

// PAN-6038 (WI-16): the control strip and the agent strip.

const control = (controller: BrowserStreamControl['controller'], agent: BrowserStreamControl['agent'] = null): BrowserStreamControl => ({
  type: 'control',
  canOperate: true,
  controller,
  agent,
  generation: 3,
  dialog: null,
})

describe('BrowserControlStrip', () => {
  it('says "You have control" with Release control for the controller', () => {
    const onRelease = vi.fn()
    render(<BrowserControlStrip control={control('you')} latencyMs={null} onTake={vi.fn()} onRelease={onRelease} />)
    expect(screen.getByRole('status')).toHaveTextContent('You have control')
    fireEvent.click(screen.getByRole('button', { name: 'Release control' }))
    expect(onRelease).toHaveBeenCalled()
  })

  it('offers an enabled Take control while another viewer controls the tab, and shows the latency', () => {
    const onTake = vi.fn()
    render(<BrowserControlStrip control={control('another-viewer')} latencyMs={42} onTake={onTake} onRelease={vi.fn()} />)
    expect(screen.getByRole('status')).toHaveTextContent('Another viewer has control')
    const take = screen.getByRole('button', { name: 'Take control' })
    expect(take).toBeEnabled()
    fireEvent.click(take)
    expect(onTake).toHaveBeenCalled()
    expect(screen.getByText('Streamed · 42 ms')).toBeTruthy()
  })

  it('says Watching for an unclaimed tab and Connecting before any control', () => {
    const { rerender } = render(<BrowserControlStrip control={control('unclaimed')} latencyMs={null} onTake={vi.fn()} onRelease={vi.fn()} />)
    expect(screen.getByRole('status')).toHaveTextContent('Watching')
    rerender(<BrowserControlStrip control={null} latencyMs={null} onTake={vi.fn()} onRelease={vi.fn()} />)
    expect(screen.getByRole('status')).toHaveTextContent('Connecting…')
    expect(screen.queryByRole('button')).toBeNull()
  })
})

describe('BrowserAgentStrip', () => {
  it('names the agent, says input is paused, and Take control takes the tab back', () => {
    const onTake = vi.fn()
    render(<BrowserAgentStrip control={control('agent', { id: 'agent-1', label: 'ACME-42' })} onTake={onTake} />)
    expect(screen.getByRole('status')).toHaveTextContent('Work agent ACME-42 is using this tab. Your clicks and keys are paused.')
    fireEvent.click(screen.getByRole('button', { name: 'Take control' }))
    expect(onTake).toHaveBeenCalled()
  })

  it('renders nothing unless an agent controls the tab', () => {
    const { container } = render(<BrowserAgentStrip control={control('you')} onTake={vi.fn()} />)
    expect(container).toBeEmptyDOMElement()
  })
})
