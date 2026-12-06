import { act, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AgentBrowserCursor } from './AgentBrowserCursor'
import { agentBrowserCursorOpacity, CURSOR_ACTIVE_MS, cursorController } from './agentBrowserCursorLogic'

// PAN-6042 (T3-35): the agent cursor is opaque after each pointer output, then dims by controller.

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

const cursorOf = (container: HTMLElement) => container.querySelector<HTMLElement>('[data-agent-browser-cursor]')

describe('AgentBrowserCursor', () => {
  it('renders nothing before the first pointer', () => {
    const { container } = render(<AgentBrowserCursor pointer={null} controller="agent" label="PAN-1 · work" />)
    expect(cursorOf(container)).toBeNull()
  })

  it('draws at the point with the label, opaque, then 0.35 under agent control after 700 ms', () => {
    const { container } = render(
      <AgentBrowserCursor pointer={{ phase: 'click', sequence: 1, left: 120, top: 40 }} controller="agent" label="PAN-1 · work" />,
    )
    const cursor = cursorOf(container)!
    expect(cursor.style.transform).toBe('translate3d(120px, 40px, 0)')
    expect(cursor.textContent).toContain('PAN-1 · work')
    expect(cursor.style.opacity).toBe('1')
    act(() => {
      vi.advanceTimersByTime(CURSOR_ACTIVE_MS)
    })
    expect(cursorOf(container)!.style.opacity).toBe('0.35')
  })

  it('dims to 0.18 under human control and lights up again on the next pointer', () => {
    const view = render(<AgentBrowserCursor pointer={{ phase: 'move', sequence: 1, left: 0, top: 0 }} controller="human" label="Agent" />)
    act(() => {
      vi.advanceTimersByTime(CURSOR_ACTIVE_MS)
    })
    expect(cursorOf(view.container)!.style.opacity).toBe('0.18')
    view.rerender(<AgentBrowserCursor pointer={{ phase: 'move', sequence: 2, left: 5, top: 5 }} controller="human" label="Agent" />)
    expect(cursorOf(view.container)!.style.opacity).toBe('1')
  })
})

describe('agentBrowserCursorLogic', () => {
  it('ports the t3code opacities and reads the controller', () => {
    expect(agentBrowserCursorOpacity(true, 'human')).toBe(1)
    expect(agentBrowserCursorOpacity(false, 'agent')).toBe(0.35)
    expect(agentBrowserCursorOpacity(false, 'none')).toBe(0.35)
    expect(agentBrowserCursorOpacity(false, 'human')).toBe(0.18)
    const control = (controller: 'you' | 'another-viewer' | 'agent' | 'unclaimed') =>
      ({ type: 'control', canOperate: true, controller, agent: null, generation: 1, dialog: null }) as const
    expect(cursorController(control('you'))).toBe('human')
    expect(cursorController(control('another-viewer'))).toBe('human')
    expect(cursorController(control('agent'))).toBe('agent')
    expect(cursorController(control('unclaimed'))).toBe('none')
    expect(cursorController(null)).toBe('none')
  })
})
