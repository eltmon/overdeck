/** PAN-6669 WI-12: the dashboard-token theme for the timelapse player (PRD D11). */
import { afterEach, describe, expect, it } from 'vitest'

import { timelapseTheme } from '../timelapseTheme'

const TOKENS: Record<string, string> = {
  '--background': '#080b10',
  '--foreground': '#e5e7eb',
  '--muted-foreground': '#9ca3af',
  '--primary': 'oklch(0.588 0.217 264)',
  '--border': 'color-mix(in srgb, white 6%, transparent)',
  '--faint-foreground': '#6b7280',
  '--font-sans': '"Geist Variable", system-ui, sans-serif',
  '--font-mono-ui': 'ui-monospace, monospace',
}

function rootWith(tokens: Record<string, string>): HTMLElement {
  const root = document.createElement('div')
  for (const [name, value] of Object.entries(tokens)) root.style.setProperty(name, value)
  document.body.appendChild(root)
  return root
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('timelapseTheme', () => {
  it('maps each token through the probe and keeps the fonts', () => {
    const probe = (value: string) => `rgba(converted:${value})`
    expect(timelapseTheme(probe, rootWith(TOKENS))).toEqual({
      background: 'rgba(converted:#080b10)',
      text: 'rgba(converted:#e5e7eb)',
      mutedText: 'rgba(converted:#9ca3af)',
      accent: 'rgba(converted:oklch(0.588 0.217 264))',
      edge: 'rgba(converted:color-mix(in srgb, white 6%, transparent))',
      directory: 'rgba(converted:#6b7280)',
      fontFamily: '"Geist Variable", system-ui, sans-serif',
      monoFontFamily: 'ui-monospace, monospace',
    })
  })

  it('leaves out a token the probe cannot convert', () => {
    const probe = (value: string) => (value.startsWith('oklch') ? null : 'rgba(1,2,3,1)')
    const theme = timelapseTheme(probe, rootWith(TOKENS))
    expect(theme.accent).toBeUndefined()
    expect(theme.background).toBe('rgba(1,2,3,1)')
  })
})
