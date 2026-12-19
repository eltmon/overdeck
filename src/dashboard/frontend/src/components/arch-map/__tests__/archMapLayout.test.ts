import { describe, it, expect } from 'vitest'
import type { ArchMap, ArchMapBox } from '@overdeck/contracts'
import { layoutArchMap, OTHER_REGION_ID } from '../archMapLayout'

const box = (id: string, group?: string): ArchMapBox => ({ id, label: id, ...(group ? { group } : {}), paths: [{ globs: [`${id}/**`] }] })
const many = (prefix: string, n: number, group: string) => Array.from({ length: n }, (_, i) => box(`${prefix}${i}`, group))

function fixture(): ArchMap {
  return {
    version: 1,
    name: 'architecture',
    title: 'Demo',
    groups: [
      { id: 'surface', label: 'Surfaces' },
      { id: 'core', label: 'Core' },
      { id: 'empty', label: 'Empty' },
      { id: 'data', label: 'Data' },
    ],
    boxes: [box('cli', 'surface'), box('dash', 'surface'), box('docs', 'surface'), ...many('c', 5, 'core'), box('db', 'data'), box('stray', 'nope')],
    edges: [{ from: 'cli', to: 'c0' }],
  }
}

describe('layoutArchMap (PAN-6725 D-6)', () => {
  it('stacks a group of 3 boxes in one column', () => {
    const layout = layoutArchMap(fixture())
    expect(['cli', 'dash', 'docs'].map((id) => layout.boxes[id].y)).toEqual([34, 134, 234])
    expect(new Set(['cli', 'dash', 'docs'].map((id) => layout.boxes[id].x)).size).toBe(1)
    expect(layout.boxes.cli.x).toBe(14)
  })

  it('splits a group of 5 boxes into 2 columns of 3 and a group of 9 into 3 columns', () => {
    const layout = layoutArchMap(fixture())
    const core = layout.regions.find((region) => region.id === 'core')!
    expect(layout.boxes.c3).toEqual({ x: core.x + 14 + 184 + 52, y: 34 })
    expect(layout.boxes.c2.y).toBe(234)
    expect(core.width).toBe(2 * 184 + 52 + 28)

    const nine = layoutArchMap({ version: 1, name: 'n', title: 'N', groups: [{ id: 'g', label: 'G' }], boxes: many('b', 9, 'g') })
    expect(new Set(Object.values(nine.boxes).map((p) => p.x)).size).toBe(3)
  })

  it('puts boxes with an unknown group in the Other region and skips empty groups', () => {
    const layout = layoutArchMap(fixture())
    expect(layout.regions.map((region) => region.id)).toEqual(['surface', 'core', 'data', OTHER_REGION_ID])
    const other = layout.regions.find((region) => region.id === OTHER_REGION_ID)!
    expect(other.label).toBe('Other')
    expect(layout.boxes.stray.x).toBe(other.x + 14)
  })

  it('gives every region the tallest height and is deterministic', () => {
    const map = fixture()
    const layout = layoutArchMap(map)
    expect(new Set(layout.regions.map((region) => region.height))).toEqual(new Set([34 + 3 * 100]))
    expect(layout.height).toBe(334)
    expect(layoutArchMap(map)).toEqual(layout)
  })
})
