import { afterEach, describe, expect, it } from 'vitest'
import {
  applyPreviewScrollRatio,
  readPreviewScrollRatio,
  setPendingPreviewScroll,
  takePendingPreviewScroll,
} from '../preview-scroll'

function scrollable(scrollHeight: number, clientHeight: number, scrollTop: number): HTMLDivElement {
  const el = document.createElement('div')
  el.setAttribute('data-testid', 'code-pane-markdown')
  Object.defineProperty(el, 'scrollHeight', { configurable: true, value: scrollHeight })
  Object.defineProperty(el, 'clientHeight', { configurable: true, value: clientHeight })
  Object.defineProperty(el, 'scrollTop', { configurable: true, writable: true, value: scrollTop })
  return el
}

describe('preview-scroll (PAN-6387 D10)', () => {
  afterEach(() => {
    takePendingPreviewScroll('p1')
  })

  it('take returns a pending ratio once', () => {
    setPendingPreviewScroll('p1', 0.25)
    expect(takePendingPreviewScroll('p1')).toBe(0.25)
    expect(takePendingPreviewScroll('p1')).toBeUndefined()
  })

  it('set keeps 0 (the top) and ignores negatives, values above 1 and NaN', () => {
    setPendingPreviewScroll('p1', 0)
    expect(takePendingPreviewScroll('p1')).toBe(0)
    setPendingPreviewScroll('p1', -0.1)
    expect(takePendingPreviewScroll('p1')).toBeUndefined()
    setPendingPreviewScroll('p1', 1.5)
    expect(takePendingPreviewScroll('p1')).toBeUndefined()
    setPendingPreviewScroll('p1', Number.NaN)
    expect(takePendingPreviewScroll('p1')).toBeUndefined()
  })

  it('read returns scrollTop over the scrollable range', () => {
    const root = document.createElement('div')
    root.appendChild(scrollable(1000, 200, 400))
    expect(readPreviewScrollRatio(root)).toBe(0.5)
  })

  it('read returns undefined with no Preview', () => {
    expect(readPreviewScrollRatio(document.createElement('div'))).toBeUndefined()
    expect(readPreviewScrollRatio(null)).toBeUndefined()
  })

  it('apply sets scrollTop from the ratio', () => {
    const el = scrollable(1000, 200, 0)
    applyPreviewScrollRatio(el, 0.25)
    expect(el.scrollTop).toBe(200)
  })
})
