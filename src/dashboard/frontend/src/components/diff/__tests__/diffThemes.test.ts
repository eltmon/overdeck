import { resolveTheme } from '@pierre/diffs'
import { describe, expect, it } from 'vitest'

// PAN-7805: @pierre/theming loads its themes through `shiki/core`, which it names only as an optional
// peer. It finds it because our package.json has `shiki` 3. Without that Vite builds a chunk that
// throws, and each page with a diff reloads again and again.
describe('the themes of @pierre/diffs', () => {
  it.each(['pierre-dark', 'pierre-light'] as const)('loads %s', async (name) => {
    expect((await resolveTheme(name)).name).toBe(name)
  })
})
