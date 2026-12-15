import { describe, expect, it } from 'vitest';

import {
  NAV_BEGIN,
  NAV_END,
  extractLinks,
  parseToc,
  parseWikiFrontMatter,
  pageTitle,
  relativeHref,
  renderNavBlock,
  replaceNavBlock,
  resolveWikiHref,
  stripHeadingId,
  stripNavBlock,
} from '../format.js';
import type { WikiFrontMatter } from '../types.js';

describe('parseToc', () => {
  it('parseToc reads parts, intros and numbered entries', () => {
    const text = [
      '# Reading path',
      '',
      '## Why this exists',
      '',
      'Intro sentence for part one.',
      '',
      '1. [Problem](a.md) — the problem statement',
      '2. [Context](b.md) — the context',
      '',
      '## What we found',
      '',
      'Intro for part two.',
      '',
      '3. [Findings](sub/c.md) — what we found',
      '',
    ].join('\n');

    const toc = parseToc(text, 'wiki/toc.md');

    expect(toc.path).toBe('wiki/toc.md');
    expect(toc.parts).toHaveLength(2);

    const [partOne, partTwo] = toc.parts;
    expect(partOne.title).toBe('Why this exists');
    expect(partOne.intro).toBe('Intro sentence for part one.');
    expect(partOne.entries).toEqual([
      { number: 1, title: 'Problem', path: 'wiki/a.md', description: 'the problem statement', line: 7 },
      { number: 2, title: 'Context', path: 'wiki/b.md', description: 'the context', line: 8 },
    ]);

    expect(partTwo.title).toBe('What we found');
    expect(partTwo.intro).toBe('Intro for part two.');
    expect(partTwo.entries).toEqual([
      { number: 3, title: 'Findings', path: 'wiki/sub/c.md', description: 'what we found', line: 14 },
    ]);
  });

  it('parseToc strips a trailing {#id} (okf#14) from a part title', () => {
    const toc = parseToc('## Basics {#basics}\n\n1. [A](a.md) — a\n', 'wiki/toc.md');
    expect(toc.parts[0].title).toBe('Basics');
  });

  it('parseToc puts entries before any heading in an untitled part', () => {
    const text = [
      '1. [First](a.md) — first page',
      '',
      '## Later part',
      '',
      '2. [Second](b.md) — second page',
    ].join('\n');

    const toc = parseToc(text, 'wiki/toc.md');

    expect(toc.parts).toHaveLength(2);
    expect(toc.parts[0].title).toBe('');
    expect(toc.parts[0].entries).toHaveLength(1);
    expect(toc.parts[0].entries[0].number).toBe(1);
    expect(toc.parts[1].title).toBe('Later part');
    expect(toc.parts[1].entries[0].number).toBe(2);
  });

  it('parseToc ignores entries inside a code fence', () => {
    const text = [
      '## Part',
      '',
      '1. [Real](a.md) — real entry',
      '',
      '```',
      '2. [Fake](b.md) — should be ignored',
      '```',
      '',
    ].join('\n');

    const toc = parseToc(text, 'wiki/toc.md');

    expect(toc.parts).toHaveLength(1);
    expect(toc.parts[0].entries).toHaveLength(1);
    expect(toc.parts[0].entries[0].title).toBe('Real');
  });
});

describe('resolveWikiHref', () => {
  it('resolveWikiHref resolves ../ and ./ and drops fragments', () => {
    expect(resolveWikiHref('wiki/a/b.md', '../c.md#x')).toBe('wiki/c.md');
    expect(resolveWikiHref('wiki/a/b.md', './c.md')).toBe('wiki/a/c.md');
  });

  it('resolveWikiHref returns null for a URL, an absolute path, a bare fragment and a path that leaves the root', () => {
    expect(resolveWikiHref('index.md', 'https://example.com/page')).toBeNull();
    expect(resolveWikiHref('index.md', '/abs/path.md')).toBeNull();
    expect(resolveWikiHref('index.md', '#section')).toBeNull();
    expect(resolveWikiHref('index.md', '../outside.md')).toBeNull();
  });
});

describe('extractLinks', () => {
  it('extractLinks skips code fences, code spans and the navigation footer', () => {
    const text = [
      '# Page',
      '',
      'See [Intro](intro.md) and ![Diagram](diagram.png).',
      '',
      'Inline `[fake](fake.md)` code span should be skipped.',
      '',
      '```',
      '[fenced](fenced.md)',
      '```',
      '',
      NAV_BEGIN,
      '---',
      'Previous: [Before](before.md) | [Contents](toc.md) | Next: [After](after.md)',
      NAV_END,
      '',
    ].join('\n');

    const links = extractLinks(text);

    expect(links.map((l) => l.href)).toEqual(['intro.md', 'diagram.png']);
    expect(links[0].line).toBe(3);
    expect(links[1].line).toBe(3);
  });

  it('extractLinks keeps the image of an image link and skips nested brackets', () => {
    const text = '[![Badge](badge.svg)](https://example.com) and [a [b] c](x.md)';
    expect(extractLinks(text)).toEqual([{ href: 'badge.svg', line: 1 }]);
  });

  // PAN-6403: the old pattern took quadratic time on a line of `[` with no `]`
  // (seconds at 50,000 brackets); the linear one finishes well inside the default
  // test timeout, and the link on the next line is still found.
  it('extractLinks scans a line of 200,000 unclosed brackets in linear time', () => {
    const text = `${'['.repeat(200_000)}\n[End](end.md)`;
    expect(extractLinks(text)).toEqual([{ href: 'end.md', line: 2 }]);
  });

  it('extractLinks finds a link with a title', () => {
    const text = 'See [Intro](intro.md "The intro page") for more.';
    expect(extractLinks(text)).toEqual([{ href: 'intro.md', line: 1 }]);
  });

  it('extractLinks still finds links after the navigation footer', () => {
    const text = [
      '# Page',
      '',
      '[Before](before.md)',
      '',
      NAV_BEGIN,
      '---',
      '[Contents](toc.md)',
      NAV_END,
      '',
      '## More content',
      '',
      '[After](after.md)',
      '',
    ].join('\n');

    const links = extractLinks(text);

    expect(links.map((l) => l.href)).toEqual(['before.md', 'after.md']);
  });
});

describe('stripNavBlock', () => {
  it('stripNavBlock removes the footer and leaves one trailing newline', () => {
    const text = [
      '# Page',
      '',
      'Content.',
      '',
      NAV_BEGIN,
      '---',
      '[Contents](toc.md)',
      NAV_END,
      '',
    ].join('\n');

    expect(stripNavBlock(text)).toBe('# Page\n\nContent.\n');
  });

  it('stripNavBlock leaves text without a footer unchanged', () => {
    const text = '# Page\n\nContent.\n';
    expect(stripNavBlock(text)).toBe(text);
  });

  it('stripNavBlock keeps content appended after the footer', () => {
    const text = [
      '# Page',
      '',
      'Content.',
      '',
      NAV_BEGIN,
      '---',
      '[Contents](toc.md)',
      NAV_END,
      '',
      '## More content',
      '',
      'Important paragraph.',
      '',
    ].join('\n');

    const stripped = stripNavBlock(text);

    expect(stripped).toContain('Important paragraph.');
    expect(stripped).not.toContain(NAV_BEGIN);
  });

  it('stripNavBlock ignores a footer example inside a fenced code block', () => {
    const text = [
      '# Page documenting the format',
      '',
      'Example footer:',
      '',
      '```',
      NAV_BEGIN,
      '---',
      'Previous: [A](a.md) | [Contents](toc.md) | Next: [B](b.md)',
      NAV_END,
      '```',
      '',
      '## More content',
      '',
      'Important paragraph.',
      '',
    ].join('\n');

    expect(stripNavBlock(text)).toBe(text);
  });
});

describe('renderNavBlock', () => {
  it('renderNavBlock omits Previous on the first page and Next on the last', () => {
    const first = renderNavBlock({ contents: 'toc.md', next: { title: 'Next Page', href: 'next.md' } });
    expect(first).not.toContain('Previous:');
    expect(first).toContain('Next: [Next Page](next.md)');

    const last = renderNavBlock({ previous: { title: 'Prev Page', href: 'prev.md' }, contents: 'toc.md' });
    expect(last).not.toContain('Next:');
    expect(last).toContain('Previous: [Prev Page](prev.md)');
  });
});

describe('replaceNavBlock', () => {
  const block = renderNavBlock({ contents: 'toc.md', next: { title: 'Next', href: 'next.md' } });

  function assertIdempotent(text: string): void {
    const once = replaceNavBlock(text, block);
    const twice = replaceNavBlock(once, block);

    expect(twice).toBe(once);
    expect(once.match(/<!-- NAV:BEGIN -->/g)).toHaveLength(1);
    expect(once.endsWith('\n')).toBe(true);
    expect(once.endsWith('\n\n')).toBe(false);
  }

  it('replaceNavBlock is idempotent for a page with exactly one trailing newline', () => {
    assertIdempotent('# Page\n\nContent.\n');
  });

  it('replaceNavBlock is idempotent for a page with no trailing newline', () => {
    assertIdempotent('# Page\n\nContent.');
  });

  it('replaceNavBlock is idempotent for a page with several trailing newlines', () => {
    assertIdempotent('# Page\n\nContent.\n\n\n');
  });

  it('replaceNavBlock is idempotent for an empty page', () => {
    assertIdempotent('');
  });
});

describe('relativeHref', () => {
  it('relativeHref walks up and down folders', () => {
    expect(relativeHref('wiki/a/b.md', 'wiki/c.md')).toBe('../c.md');
    expect(relativeHref('wiki/a/b.md', 'wiki/a/d.md')).toBe('d.md');
    expect(relativeHref('index.md', 'wiki/toc.md')).toBe('wiki/toc.md');
  });
});

describe('parseWikiFrontMatter', () => {
  it('parseWikiFrontMatter reads tags as a list and as a comma string', () => {
    const listText = ['---', 'tags:', '  - alpha', '  - beta', '---', 'Body text.'].join('\n');
    const { frontMatter: fm1, body: body1 } = parseWikiFrontMatter(listText);
    expect(fm1.tags).toEqual(['alpha', 'beta']);
    expect(body1).toBe('Body text.');

    const commaText = ['---', 'tags: alpha, beta', '---', 'Body text.'].join('\n');
    const { frontMatter: fm2 } = parseWikiFrontMatter(commaText);
    expect(fm2.tags).toEqual(['alpha', 'beta']);
  });

  it('parseWikiFrontMatter returns the whole text as body when there is no front matter', () => {
    const text = '# Heading\n\nBody.';
    const { frontMatter, body } = parseWikiFrontMatter(text);
    expect(frontMatter.tags).toEqual([]);
    expect(frontMatter.sources).toEqual([]);
    expect(body).toBe(text);
  });

  it('parseWikiFrontMatter survives invalid YAML', () => {
    const text = ['---', 'title: [unterminated', '---', 'Body.'].join('\n');
    const { frontMatter, body } = parseWikiFrontMatter(text);
    expect(frontMatter.tags).toEqual([]);
    expect(frontMatter.sources).toEqual([]);
    expect(body).toBe(text);
  });

  it('parseWikiFrontMatter reads OKF v0.2 source objects', () => {
    const text = [
      '---',
      'sources:',
      '  - id: c1',
      '    resource: "repo:src/a.ts@abc"',
      '  - id: c2',
      '    title: Spec',
      '  - id: c3',
      '  - docs/x.md',
      '---',
      'Body.',
    ].join('\n');
    const { frontMatter } = parseWikiFrontMatter(text);
    expect(frontMatter.sources).toEqual(['repo:src/a.ts@abc', 'Spec', 'c3', 'docs/x.md']);
  });

  it('parseWikiFrontMatter drops a source object with no usable field', () => {
    const text = ['---', 'sources:', '  - usage_count: 3', '---', 'Body.'].join('\n');
    const { frontMatter } = parseWikiFrontMatter(text);
    expect(frontMatter.sources).toEqual([]);
  });
});

describe('pageTitle', () => {
  it('pageTitle falls back from front matter to the first heading to the file name', () => {
    const fmWithTitle: WikiFrontMatter = { tags: [], sources: [], title: 'From Front Matter' };
    expect(pageTitle(fmWithTitle, '# Heading\n', 'wiki/page.md')).toBe('From Front Matter');

    const fmEmpty: WikiFrontMatter = { tags: [], sources: [] };
    expect(pageTitle(fmEmpty, '# Heading Text\n\nBody.', 'wiki/page.md')).toBe('Heading Text');
    expect(pageTitle(fmEmpty, 'No heading here.', 'wiki/my-page.md')).toBe('my-page');
  });

  it('pageTitle strips a trailing {#id} (okf#14) from a first-heading title', () => {
    const fmEmpty: WikiFrontMatter = { tags: [], sources: [] };
    expect(pageTitle(fmEmpty, '# Kafka log {#kafka}\n', 'a.md')).toBe('Kafka log');
  });

  it('pageTitle leaves a front matter title untouched', () => {
    const fmWithTitle: WikiFrontMatter = { tags: [], sources: [], title: 'Kept {#kept}' };
    expect(pageTitle(fmWithTitle, '# Heading\n', 'wiki/page.md')).toBe('Kept {#kept}');
  });
});

describe('stripHeadingId', () => {
  it('removes a trailing {#id}', () => {
    expect(stripHeadingId('Two layers {#two-layers}')).toBe('Two layers');
  });

  it('leaves a title with no suffix unchanged', () => {
    expect(stripHeadingId('Plain title')).toBe('Plain title');
  });
});
