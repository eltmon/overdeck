export function indexTemplate(): string {
  return [
    '# Index',
    '',
    '**Start here:** [the reading path](wiki/toc.md).',
    '',
    'This file is the catalog: one line per page, listed for lookup. Read the reading path above for the order to read them in.',
    '',
    '## Pages',
    '',
  ].join('\n');
}

export function logTemplate(today: string): string {
  return ['# Log', '', 'Entries below are appended; a past entry is never edited.', '', `## ${today}`, '', '- Wiki created.', ''].join(
    '\n',
  );
}

const DEFAULT_PARTS: ReadonlyArray<{ title: string; hint: string }> = [
  { title: 'Why this exists', hint: 'The problem this wiki was built to solve.' },
  { title: 'What the terms mean', hint: 'Shared vocabulary before anything else makes sense.' },
  { title: 'What we found', hint: 'The evidence and research behind the design.' },
  { title: 'The design', hint: 'How the pieces fit together.' },
  { title: 'How it is used', hint: 'Walking through it from the outside in.' },
  { title: 'Making it happen', hint: 'What it took to build and ship.' },
  { title: 'Where it stands', hint: 'Current state and what is still open.' },
];

export function tocTemplate(): string {
  const lines = [
    '# Reading path',
    '',
    'Every page is listed exactly once below, in the order meant to be read. Each part opens with a sentence or two that carries the story on from the part before it.',
    '',
  ];
  for (const part of DEFAULT_PARTS) {
    lines.push(`## ${part.title}`, '', `*${part.hint}*`, '');
  }
  return lines.join('\n');
}

export function schemaTemplate(): string {
  return [
    '# Wiki schema',
    '',
    'Rules for maintaining this wiki.',
    '',
    '## Layers',
    '',
    '`raw/` is immutable source material. `raw/notes/` holds claims extracted from it. `wiki/` holds pages. `index.md` is the catalog. `log.md` is append-only. `wiki/toc.md` is the reading path.',
    '',
    '## Page front matter',
    '',
    'Pages may open with YAML front matter:',
    '',
    '```yaml',
    '---',
    'title: Page title',
    'type: Guide',
    'area: some-area',
    'tags: [tag-one, tag-two]',
    'updated: 2026-01-01',
    'sources:',
    '  - raw/some-source.md',
    'description: One line.',
    '---',
    '```',
    '',
    '## Citations',
    '',
    'In `raw/notes/`, every claim ends with `(src: <file>, <YYYY-MM-DD>)`. On a page, cite with a link into `raw/`. A claim with no source is marked `(unsourced)`.',
    '',
    '## Decisions and suggestions',
    '',
    'A decision the operator made is written `**Decision (<date>):**`. An assistant proposal is written `**Suggestion:**` and is never rewritten as a decision.',
    '',
    '## Contradictions',
    '',
    'When a newer source contradicts a page, keep both with their dates under `### Superseded` and say which one is current.',
    '',
    '## No secrets',
    '',
    'Never copy a key, token, password or private URL into `raw/` or `wiki/`. Write `[redacted]` instead.',
    '',
    '## Reading path',
    '',
    'Every page appears exactly once in `wiki/toc.md`. Never edit the block between `<!-- NAV:BEGIN -->` and `<!-- NAV:END -->` by hand; run `pan wiki nav` after changing the reading path and `pan wiki lint` before finishing.',
    '',
    '## Log',
    '',
    'Append one dated entry to `log.md` per ingest, compile or query that changes the wiki.',
    '',
  ].join('\n');
}
