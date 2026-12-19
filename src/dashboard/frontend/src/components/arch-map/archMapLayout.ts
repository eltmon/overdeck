/**
 * Architecture map layout (PAN-6725 D-6): the map's groups become regions laid
 * out left to right, and each region stacks its boxes in columns of up to four
 * rows. Ported from the approved mockup's layout()
 * (docs/design/architecture-map/index.html). Pure: no DOM, no randomness.
 */
import type { ArchMap, ArchMapBox } from '@overdeck/contracts'

export const ARCH_MAP_BOX = { width: 184, height: 78 } as const

const BOX_W = ARCH_MAP_BOX.width
const BOX_H = ARCH_MAP_BOX.height
const GAP_Y = 22
const PAD = 34
const COL_GAP = 52
const GROUP_GAP = 24
const INSET = 14

/** The region id of boxes with no group, or a group the map does not declare. */
export const OTHER_REGION_ID = '__other'

export interface ArchMapRegion {
  id: string
  label: string
  x: number
  width: number
  height: number
}

export interface ArchMapLayout {
  boxes: Record<string, { x: number; y: number }>
  regions: ArchMapRegion[]
  width: number
  height: number
}

/** D-6. Pure: the same map always gives the same layout. */
export function layoutArchMap(map: ArchMap): ArchMapLayout {
  const groups = map.groups ?? []
  const declared = new Set(groups.map((group) => group.id))
  const buckets: Array<{ id: string; label: string; boxes: ArchMapBox[] }> = [
    ...groups.map((group) => ({ id: group.id, label: group.label, boxes: map.boxes.filter((box) => box.group === group.id) })),
    {
      id: OTHER_REGION_ID,
      label: 'Other',
      boxes: map.boxes.filter((box) => box.group === undefined || !declared.has(box.group)),
    },
  ]

  const boxes: ArchMapLayout['boxes'] = {}
  const regions: ArchMapRegion[] = []
  let regionX = 0
  let tallest = 0
  for (const bucket of buckets) {
    const n = bucket.boxes.length
    if (n === 0) continue
    const cols = n > 4 ? Math.ceil(n / 4) : 1
    const rows = Math.ceil(n / cols)
    bucket.boxes.forEach((box, i) => {
      const col = Math.floor(i / rows)
      const row = i % rows
      boxes[box.id] = { x: regionX + INSET + col * (BOX_W + COL_GAP), y: PAD + row * (BOX_H + GAP_Y) }
    })
    const width = cols * BOX_W + (cols - 1) * COL_GAP + 2 * INSET
    regions.push({ id: bucket.id, label: bucket.label, x: regionX, width, height: 0 })
    tallest = Math.max(tallest, PAD + rows * (BOX_H + GAP_Y))
    regionX += width + GROUP_GAP
  }

  return {
    boxes,
    regions: regions.map((region) => ({ ...region, height: tallest })),
    width: regions.length > 0 ? regionX - GROUP_GAP : 0,
    height: tallest,
  }
}
