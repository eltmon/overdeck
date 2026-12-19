import { describe, expect, it } from 'vitest'
import { codeModelUri } from '../model-uri'

describe('codeModelUri', () => {
  it('is unique per (root, path) without a ref', () => {
    expect(codeModelUri('project:x', 'src/a.ts')).toBe('overdeck-explorer://project%3Ax/src/a.ts')
  })

  it('is unique per (root, path, ref) with a ref, and differs from the no-ref uri', () => {
    const sha = 'a'.repeat(40)
    expect(codeModelUri('project:x', 'src/a.ts', sha)).toBe(`overdeck-explorer-at://project%3Ax/${sha}/src/a.ts`)
    expect(codeModelUri('project:x', 'src/a.ts', sha)).not.toBe(codeModelUri('project:x', 'src/a.ts'))
  })
})
