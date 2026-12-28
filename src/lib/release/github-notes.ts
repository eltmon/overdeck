/**
 * The text of a GitHub release from the changelog (PAN-7851). `pan release stable` takes the block that it has just folded
 * into `changelog.mdx`; `pan release notes --update` takes a later correction over.
 */
import { escapeRegExp } from './changelog-fold.js';

const DOCS = 'https://docs.overdeck.ai';

/** The notes of one version as GitHub Markdown, or null when the changelog has no block for it. */
export function changelogNotesForGitHub(changelog: string, version: string): string | null {
  const block = new RegExp(`<Update label=['"]v${escapeRegExp(version)}['"][^>]*>\\n([\\s\\S]*?)\\n</Update>`).exec(changelog)?.[1];
  if (block === undefined) return null;
  return block
    .replace(/^ {2}/gm, '')
    .replace(/^\[Compare .*$/gm, '') // the release has its own section for it
    .replace(/^#### /gm, '### ')
    .replace(/\n +(?=[^\s-]|-\S)/g, ' ') // GitHub shows a line break inside of a bullet as one
    .replaceAll('](/', `](${DOCS}/`)
    .trim();
}

/** `body` with other highlights, or null when it has no such section. */
export function withHighlights(body: string, notes: string): string | null {
  const section = /^## Highlights\n[\s\S]*?(?=\n\n## |$(?![\s\S]))/m;
  return section.test(body) ? body.replace(section, () => `## Highlights\n${notes}`) : null;
}

export interface GitHubNotesDeps {
  /** `changelog.mdx` of main. */
  readChangelog(): Promise<string>;
  readBody(tag: string): Promise<string>;
  writeBody(tag: string, body: string): Promise<void>;
}

export async function updateGitHubNotes(versionOrTag: string, deps: GitHubNotesDeps): Promise<'updated' | 'unchanged'> {
  const version = versionOrTag.replace(/^v/, '');
  const tag = `v${version}`;
  const notes = changelogNotesForGitHub(await deps.readChangelog(), version);
  if (notes === null) throw new Error(`changelog.mdx on main has no entry for ${tag}`);
  const body = (await deps.readBody(tag)).replaceAll('\r\n', '\n');
  const next = withHighlights(body, notes);
  if (next === null) throw new Error(`The GitHub release ${tag} has no section "## Highlights"`);
  if (next === body) return 'unchanged';
  await deps.writeBody(tag, next);
  return 'updated';
}
