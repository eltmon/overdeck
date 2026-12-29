import { describe, expect, it } from 'vitest';

import { foldChangelogEntries } from '../changelog-fold.js';
import { changelogNotesForGitHub, updateGitHubNotes, withHighlights } from '../github-notes.js';

const BEFORE = '---\ntitle: "x"\n---\n\n<Update label="v1.2.2" description="2026-12-01">\n  #### New\n\n  - **Old:** text.\n\n  [Compare v1.2.1...v1.2.2](https://example.com)\n</Update>\n';
const changelog = foldChangelogEntries({
  changelog: BEFORE, version: '1.2.3', date: '2026-12-28',
  entries: [
    { fileName: 'pan-1.md', content: '#### Fixed\n\n- **Costs:** 5 &#36; and 6 &#36;, see\n  [costs](/features/costs#limits).\n  - `pan cost` too,\n    --write also. ([#1](https://github.com/eltmon/overdeck/issues/1))\n' },
    { fileName: 'pan-2.md', content: '#### New\n\n- **Pictures:** ![one](/images/a.png)\n' },
  ],
});
const NOTES = `### New

- **Pictures:** ![one](https://docs.overdeck.ai/images/a.png)

### Fixed

- **Costs:** 5 &#36; and 6 &#36;, see [costs](https://docs.overdeck.ai/features/costs#limits).
  - \`pan cost\` too, --write also. ([#1](https://github.com/eltmon/overdeck/issues/1))`;

const body = (highlights: string) => `## Summary\n- Release\n\n## Highlights\n${highlights}\n\n## Breaking changes\n- None\n\n### Not published\n- x\n`;

describe('the notes of the changelog on GitHub', () => {
  it('are the block that was just folded, with links that work there', () => {
    expect(changelogNotesForGitHub(changelog, '1.2.3')).toBe(NOTES);
    expect(changelogNotesForGitHub(changelog, '1.2.2')).toBe('### New\n\n- **Old:** text.');
  });

  it('are null for a version without a block', () => {
    expect(changelogNotesForGitHub(changelog, '1.2.4')).toBeNull();
    expect(changelogNotesForGitHub(changelog, '1.2')).toBeNull();
  });

  it('replace the highlights and nothing else', () => {
    expect(withHighlights(body('_Plus 11 internal changes._'), NOTES)).toBe(body(NOTES));
    expect(withHighlights(body('- $& and $1'), '- costs $& and $1')).toBe(body('- costs $& and $1'));
    expect(withHighlights('## Summary\n', NOTES)).toBeNull();
  });
});

describe('taking a later correction over to the GitHub release', () => {
  const github = (text: string) => {
    const release = { text, writes: 0 };
    return { release, deps: { readChangelog: async () => changelog, readBody: async () => release.text, writeBody: async (_tag: string, next: string) => { release.text = next; release.writes += 1; } } };
  };

  it('writes the corrected notes once', async () => {
    const { release, deps } = github(body('old'));
    expect(await updateGitHubNotes('v1.2.3', deps)).toBe('updated');
    expect(release).toEqual({ text: body(NOTES), writes: 1 });
    expect(await updateGitHubNotes('1.2.3', deps)).toBe('unchanged');
    expect(release.writes).toBe(1);
  });

  it('takes the line ends that GitHub gives a text from its own editor', async () => {
    const { release, deps } = github(body(NOTES).replaceAll('\n', '\r\n'));
    expect(await updateGitHubNotes('v1.2.3', deps)).toBe('unchanged');
    expect(release.writes).toBe(0);
  });

  it('writes nothing without a block or without the section', async () => {
    const { release, deps } = github('## Summary\n');
    await expect(updateGitHubNotes('v1.2.4', deps)).rejects.toThrow('changelog.mdx on main has no entry for v1.2.4');
    await expect(updateGitHubNotes('v1.2.3', deps)).rejects.toThrow('has no section "## Highlights"');
    expect(release.writes).toBe(0);
  });
});
