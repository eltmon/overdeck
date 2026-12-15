import rehypeSanitize, { defaultSchema } from 'rehype-sanitize'
import type { Element, Root, RootContent } from 'hast'
import { describe, expect, it } from 'vitest'

import { DOC_PREVIEW_SANITIZE_SCHEMA } from '../markdownDocSanitize'

function element(tagName: string, properties: Record<string, unknown>, children: RootContent[] = []): Element {
  return { type: 'element', tagName, properties, children } as Element
}

function text(value: string): RootContent {
  return { type: 'text', value } as RootContent
}

function tree(children: RootContent[]): Root {
  return { type: 'root', children }
}

function collectText(node: Root | RootContent): string[] {
  const out: string[] = []
  if (node.type === 'text') out.push(node.value)
  if ('children' in node && Array.isArray(node.children)) {
    for (const child of node.children as RootContent[]) out.push(...collectText(child))
  }
  return out
}

function sanitizeWithSchema(input: Root): Root {
  return rehypeSanitize(DOC_PREVIEW_SANITIZE_SCHEMA)(input)
}

describe('DOC_PREVIEW_SANITIZE_SCHEMA', () => {
  it('keeps data-heading-slug on h1 and h2, and h2 sr-only class', () => {
    const input = tree([
      element('h1', { dataHeadingSlug: 'top' }, [text('Top')]),
      element('h2', { dataHeadingSlug: 'install', className: ['sr-only'] }, [text('Install')]),
    ])
    const output = sanitizeWithSchema(input)
    const [h1, h2] = output.children as Element[]
    expect(h1.properties.dataHeadingSlug).toBe('top')
    expect(h2.properties.dataHeadingSlug).toBe('install')
    expect(h2.properties.className).toEqual(['sr-only'])
  })

  it('keeps data-heading-id alongside data-heading-slug', () => {
    const input = tree([
      element('h2', { dataHeadingId: 'two-layers', dataHeadingSlug: 'two-layers' }, [text('Two layers')]),
    ])
    const output = sanitizeWithSchema(input)
    const [h2] = output.children as Element[]
    expect(h2.properties.dataHeadingId).toBe('two-layers')
    expect(h2.properties.dataHeadingSlug).toBe('two-layers')
  })

  it('keeps a file:line href', () => {
    const input = tree([element('a', { href: 'src/a.ts:12' }, [text('At')])])
    const output = sanitizeWithSchema(input)
    const [a] = output.children as Element[]
    expect(a.properties.href).toBe('src/a.ts:12')
  })

  it('keeps the README logo tags', () => {
    const input = tree([
      element('div', { align: 'center' }, [
        element('picture', {}, [
          element('source', { srcSet: 'logo/d.svg', media: '(prefers-color-scheme: dark)' }),
          element('img', { src: 'logo/l.svg', alt: 'Overdeck', width: '300' }),
        ]),
      ]),
    ])
    const output = sanitizeWithSchema(input)
    const [div] = output.children as Element[]
    expect(div.tagName).toBe('div')
    expect(div.properties.align).toBe('center')
    const [picture] = div.children as Element[]
    expect(picture.tagName).toBe('picture')
    const [source, img] = picture.children as Element[]
    expect(source.tagName).toBe('source')
    expect(source.properties.srcSet).toBe('logo/d.svg')
    expect(source.properties.media).toBe('(prefers-color-scheme: dark)')
    expect(img.tagName).toBe('img')
    expect(img.properties.src).toBe('logo/l.svg')
    expect(img.properties.alt).toBe('Overdeck')
    expect(img.properties.width).toBe('300')
  })

  it('keeps details, summary, kbd, br, sub, sup', () => {
    const input = tree([
      element('details', {}, [element('summary', {}, [text('More')])]),
      element('kbd', {}, [text('Ctrl')]),
      element('br', {}),
      element('sub', {}, [text('x')]),
      element('sup', {}, [text('y')]),
    ])
    const output = sanitizeWithSchema(input)
    const tags = (output.children as Element[]).map((node) => node.tagName)
    expect(tags).toEqual(['details', 'kbd', 'br', 'sub', 'sup'])
    const [details] = output.children as Element[]
    const [summary] = details.children as Element[]
    expect(summary.tagName).toBe('summary')
  })

  it("keeps a code block's language class", () => {
    const input = tree([
      element('pre', {}, [element('code', { className: ['language-ts'] }, [text('const a = 1')])]),
    ])
    const output = sanitizeWithSchema(input)
    const [pre] = output.children as Element[]
    const [code] = pre.children as Element[]
    expect(code.properties.className).toEqual(['language-ts'])
  })

  it('strips script, style, iframe, svg, noscript, textarea and title with their text', () => {
    const input = tree([
      element('script', {}, [text('LEAK')]),
      element('style', {}, [text('LEAK')]),
      element('iframe', {}, [text('LEAK')]),
      element('svg', {}, [text('LEAK')]),
      element('noscript', {}, [text('LEAK')]),
      element('textarea', {}, [text('LEAK')]),
      element('title', {}, [text('LEAK')]),
    ])
    const output = sanitizeWithSchema(input)
    expect(collectText(output)).not.toContain('LEAK')
  })

  it('drops event handlers, style attributes and data: src', () => {
    const input = tree([
      element('img', { src: 'data:image/png;base64,AAA', onError: 'x()', style: 'color:red', alt: 'a' }),
    ])
    const output = sanitizeWithSchema(input)
    const [img] = output.children as Element[]
    expect(img.properties).toEqual({ alt: 'a' })
  })

  it('does not change defaultSchema', () => {
    expect(defaultSchema.protocols?.href).toContain('https')
    expect(defaultSchema.strip).toEqual(['script'])
  })
})
