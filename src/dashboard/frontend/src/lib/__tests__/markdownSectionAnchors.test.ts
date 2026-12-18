import { describe, expect, it } from 'vitest';

import { hasSection, sectionAnchors } from '../markdownSectionAnchors';

describe('sectionAnchors', () => {
  it('includes both explicit ids and auto slugs', () => {
    const anchors = sectionAnchors('## Two layers {#two-layers}\n\n## Plain\n');
    expect(anchors).toEqual(new Set(['two-layers', 'plain']));
  });

  it('de-duplicates repeated headings', () => {
    const anchors = sectionAnchors('## Intro\n\n## Intro\n');
    expect(anchors).toEqual(new Set(['intro', 'intro-1']));
  });

  it('does not treat a comment-like line in a fenced code block as an anchor', () => {
    const anchors = sectionAnchors('## Setup\n\n```\n# not a heading\n```\n');
    expect(anchors).toEqual(new Set(['setup']));
  });
});

describe('hasSection', () => {
  it('finds an anchor via GitHub normalization', () => {
    const anchors = sectionAnchors('## Two Layers\n');
    expect(hasSection(anchors, 'Two-Layers')).toBe(true);
  });

  it('is false for an absent id', () => {
    const anchors = sectionAnchors('## Two Layers\n');
    expect(hasSection(anchors, 'missing')).toBe(false);
  });
});
