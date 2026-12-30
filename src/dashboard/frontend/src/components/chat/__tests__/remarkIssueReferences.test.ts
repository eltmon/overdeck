import { describe, expect, it } from 'vitest';
import { issueNumberPattern, MAY_NAME_ISSUE, remarkIssueReferences } from '../remarkIssueReferences';

interface MarkdownNode { type: string; value?: string; url?: string; title?: string | null; children?: MarkdownNode[] }

const PATTERN = issueNumberPattern([
  { key: 'overdeck', path: '/o', issuePrefixes: ['PAN', 'OVR'], tracker: 'github' },
  { key: 'old-server', path: '/m', linearTeam: 'MIN' },
  { key: 'stories', path: '/r', issuePrefixes: ['US', 'DE'], tracker: 'rally' },
  { key: 'none', path: '/n' },
]);

function run(...children: MarkdownNode[]): MarkdownNode[] {
  const tree = { type: 'root', children: [{ type: 'paragraph', children }] };
  remarkIssueReferences({ pattern: PATTERN })(tree);
  return tree.children[0]!.children!;
}
const text = (value: string): MarkdownNode => ({ type: 'text', value });
/** The addresses that the plugin gives the numbers of one text. */
const linked = (value: string) => run(text(value)).filter((node) => node.type === 'link').map((node) => node.url);

describe('remarkIssueReferences (PAN-8027)', () => {
  it('splits a text around its numbers and keeps every character', () => {
    expect(run(text('Do PAN-123, then MIN-7.'))).toEqual([
      text('Do '),
      { type: 'link', url: '/issues/PAN-123', title: null, children: [text('PAN-123')] },
      text(', then '),
      { type: 'link', url: '/issues/MIN-7', title: null, children: [text('MIN-7')] },
      text('.'),
    ]);
  });

  it.each([
    ['(PAN-1)', ['/issues/PAN-1']],
    ['PAN-1: OVR-2 "PAN-3"', ['/issues/PAN-1', '/issues/OVR-2', '/issues/PAN-3']],
    ['US123 and DE-4', ['/issues/US123', '/issues/DE-4']],
  ])('links %s', (value, urls) => {
    expect(linked(value)).toEqual(urls);
  });

  it.each([
    'UTF-8', '#123', 'ABC-1', 'PAN123', 'pan-123', 'PAN-', 'XPAN-1', 'PAN-12345678', 'PAN-1a', 'PAN-1-draft', 'PAN-1.5',
    'example.com/PAN-1', 'feature-PAN-1', 'PAN-1.md', 'PAN-1/notes.md', 'v.PAN-1', 'US123.txt',
  ])('leaves %s alone', (value) => {
    expect(run(text(value))).toEqual([text(value)]);
  });

  it('links an inline code value only when the number is all of it', () => {
    const code = (value: string) => ({ type: 'inlineCode', value });
    expect(run(code('PAN-5'), code('pan done PAN-5'))).toEqual([
      { type: 'link', url: '/issues/PAN-5', title: null, children: [code('PAN-5')] },
      code('pan done PAN-5'),
    ]);
  });

  it('goes into emphasis, and skips code blocks and links', () => {
    const nodes = ['code', 'link', 'linkReference', 'definition'].map((type) => ({ type, children: [text('PAN-6')] }));
    expect(run(...structuredClone(nodes))).toEqual(nodes);
    expect(run({ type: 'strong', children: [text('PAN-6')] })[0]!.children![0]).toMatchObject({ type: 'link', url: '/issues/PAN-6' });
  });

  it('has no pattern without a prefix, and then changes nothing', () => {
    expect(issueNumberPattern([])).toBe('');
    const tree = { type: 'paragraph', children: [text('PAN-1')] };
    remarkIssueReferences({ pattern: '' })(tree);
    expect(tree.children).toEqual([text('PAN-1')]);
  });

  it('reads the project list only for a text that can name an issue', () => {
    expect(['PAN-1', 'US12'].every((value) => MAY_NAME_ISSUE.test(value))).toBe(true);
    expect(MAY_NAME_ISSUE.test('Nothing here, not even 12 or pan-1.')).toBe(false);
  });
});
