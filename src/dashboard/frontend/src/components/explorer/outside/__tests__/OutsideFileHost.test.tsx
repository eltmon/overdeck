import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../OutsideFileView', () => ({
  OutsideFileView: (props: { rootId: string; path: string; inDialog?: boolean }) => (
    <div data-testid="view" data-root={props.rootId} data-path={props.path} data-dialog={String(props.inDialog)} />
  ),
}))

const { OutsideFileHost } = await import('../OutsideFileHost')
const { useOutsideFileStore } = await import('../outsideFileStore')

beforeEach(() => useOutsideFileStore.getState().close())

describe('OutsideFileHost', () => {
  it('shows the file in a dialog named after it, and closes', async () => {
    render(<OutsideFileHost />)
    expect(screen.queryByRole('dialog')).toBeNull()
    act(() => useOutsideFileStore.getState().open({ rootId: 'outside:%2Fdata', path: 'a.md' }))
    const dialog = await screen.findByRole('dialog', { name: 'a.md' })
    const view = await within(dialog).findByTestId('view')
    expect(view.dataset).toMatchObject({ root: 'outside:%2Fdata', path: 'a.md', dialog: 'true' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
