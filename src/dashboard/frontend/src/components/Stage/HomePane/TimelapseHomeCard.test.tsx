/** PAN-6669 WI-14: the Project home Timelapse card. */
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { TimelapseHomeCard } from './TimelapseHomeCard'

describe('TimelapseHomeCard', () => {
  it('opens the timelapse from its button', () => {
    const onOpen = vi.fn()
    render(<TimelapseHomeCard onOpen={onOpen} />)
    fireEvent.click(screen.getByRole('button', { name: 'Open timelapse' }))
    expect(onOpen).toHaveBeenCalledTimes(1)
  })
})
