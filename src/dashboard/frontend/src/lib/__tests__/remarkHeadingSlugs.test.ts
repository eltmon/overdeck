import { describe, expect, it } from 'vitest';

import { findHeadingBySlug, headingSlug, remarkHeadingSlugs } from '../remarkHeadingSlugs';

interface TestNode {
  type: string;
  value?: string;
  children?: TestNode[];
  data?: { hProperties?: Record<string, unknown> } & Record<string, unknown>;
}

function heading(...children: TestNode[]): TestNode {
  return { type: 'heading', children };
}

function text(value: string): TestNode {
  return { type: 'text', value };
}

function slugOf(node: TestNode): unknown {
  return node.data?.hProperties?.['data-heading-slug'];
}

describe('headingSlug', () => {
  it('slugs punctuation and spaces like GitHub', () => {
    expect(headingSlug('Fort 3D — Supply!')).toBe('fort-3d--supply');
  });

  it('keeps unicode letters', () => {
    expect(headingSlug('Über Café')).toBe('über-café');
  });
});

describe('remarkHeadingSlugs', () => {
  it('de-duplicates repeated headings', () => {
    const tree: TestNode = {
      type: 'root',
      children: [heading(text('Intro')), heading(text('Intro')), heading(text('Intro'))],
    };
    remarkHeadingSlugs()(tree);
    expect(tree.children?.map(slugOf)).toEqual(['intro', 'intro-1', 'intro-2']);
  });

  it('sets hProperties on heading nodes', () => {
    const headingNode = heading(text('Fort 3D'));
    headingNode.data = { hProperties: { id: 'keep-me' } };
    const tree: TestNode = { type: 'root', children: [headingNode] };
    remarkHeadingSlugs()(tree);
    expect(headingNode.data?.hProperties).toEqual({ id: 'keep-me', 'data-heading-slug': 'fort-3d' });
  });

  it('collects text from inlineCode descendants and leaves non-headings alone', () => {
    const codeHeading = heading(text('Run '), { type: 'inlineCode', value: 'pan done' });
    const paragraph: TestNode = { type: 'paragraph', children: [text('not a heading')] };
    const tree: TestNode = { type: 'root', children: [codeHeading, paragraph] };
    remarkHeadingSlugs()(tree);
    expect(slugOf(codeHeading)).toBe('run-pan-done');
    expect(paragraph.data).toBeUndefined();
  });

  function idOf(node: TestNode): unknown {
    return node.data?.hProperties?.['data-heading-id'];
  }

  it('takes an explicit {#id}, strips it from the text, and sets data-heading-id', () => {
    const headingNode = heading(text('Two layers {#two-layers}'));
    const tree: TestNode = { type: 'root', children: [headingNode] };
    remarkHeadingSlugs()(tree);
    expect(slugOf(headingNode)).toBe('two-layers');
    expect(idOf(headingNode)).toBe('two-layers');
    expect(headingNode.children?.[0]?.value).toBe('Two layers');
  });

  it('removes the text node when stripping {#id} leaves it empty', () => {
    const headingNode = heading({ type: 'inlineCode', value: 'pan done' }, text(' {#foo}'));
    const tree: TestNode = { type: 'root', children: [headingNode] };
    remarkHeadingSlugs()(tree);
    expect(slugOf(headingNode)).toBe('foo');
    expect(headingNode.children).toHaveLength(1);
  });

  it('an explicit id wins over an equal earlier auto slug', () => {
    const setup = heading(text('Setup'));
    const install = heading(text('Install {#setup}'));
    const tree: TestNode = { type: 'root', children: [setup, install] };
    remarkHeadingSlugs()(tree);
    expect(slugOf(setup)).toBe('setup-1');
    expect(slugOf(install)).toBe('setup');
    expect(idOf(install)).toBe('setup');
    expect(idOf(setup)).toBeUndefined();
  });

  it('a heading with no {#id} gets no data-heading-id', () => {
    const headingNode = heading(text('Plain'));
    const tree: TestNode = { type: 'root', children: [headingNode] };
    remarkHeadingSlugs()(tree);
    expect(idOf(headingNode)).toBeUndefined();
  });

  it('{#x} inside inline code is not taken as an explicit id', () => {
    const headingNode = heading({ type: 'inlineCode', value: '{#x}' });
    const tree: TestNode = { type: 'root', children: [headingNode] };
    remarkHeadingSlugs()(tree);
    expect(idOf(headingNode)).toBeUndefined();
    expect(slugOf(headingNode)).toBe('x');
  });
});

describe('findHeadingBySlug', () => {
  function divWithHeading(slug: string): HTMLDivElement {
    const div = document.createElement('div');
    const h2 = document.createElement('h2');
    h2.setAttribute('data-heading-slug', slug);
    div.appendChild(h2);
    return div;
  }

  it('finds an exact slug', () => {
    const div = divWithHeading('roles');
    expect(findHeadingBySlug(div, 'roles')).toBe(div.querySelector('h2'));
  });

  it('falls back to the normalized slug', () => {
    const div = divWithHeading('roles');
    expect(findHeadingBySlug(div, 'Roles')).toBe(div.querySelector('h2'));
  });

  it('returns null when nothing matches', () => {
    const div = divWithHeading('roles');
    expect(findHeadingBySlug(div, 'missing')).toBeNull();
  });
});
