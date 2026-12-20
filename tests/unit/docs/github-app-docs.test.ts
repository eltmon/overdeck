/** PAN-6896: configuration/github-app.mdx shows exactly the permissions and events of the one list. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  GITHUB_APP_EVENTS, GITHUB_APP_PERMISSIONS, GITHUB_EVENT_DOCS_URL, GITHUB_PERMISSION_DOCS_URL,
} from '../../../src/lib/github-app-requirements.js';

const page = readFileSync(resolve(import.meta.dirname, '../../../configuration/github-app.mdx'), 'utf8');
const githubState = readFileSync(resolve(import.meta.dirname, '../../../docs/GITHUB-STATE.md'), 'utf8');
const architectureCaching = readFileSync(resolve(import.meta.dirname, '../../../docs/ARCHITECTURE-CACHING.md'), 'utf8');
const issueTrackers = readFileSync(resolve(import.meta.dirname, '../../../configuration/issue-trackers.mdx'), 'utf8');

/** The body rows of the table under `### <heading>`, each as its cells joined by ` | `. */
function tableRows(heading: string): string[] {
  const section = page.split(`\n### ${heading}\n`)[1]?.split('\n## ')[0]?.split('\n### ')[0] ?? '';
  return section.split('\n').filter((line) => line.startsWith('|')).slice(2)
    .map((line) => line.slice(1, -1).split('|').map((cell) => cell.trim()).join(' | '));
}

function expectSameRows(documented: string[], listed: string[]): void {
  expect(listed.filter((row) => !documented.includes(row)), 'rows to add to configuration/github-app.mdx').toEqual([]);
  expect(documented.filter((row) => !listed.includes(row)), 'rows that src/lib/github-app-requirements.ts does not have').toEqual([]);
  expect(documented).toHaveLength(listed.length);
}

describe('configuration/github-app.mdx', () => {
  it('documents every permission with its access, tier and reason', () => {
    expectSameRows(
      tableRows('Permissions'),
      GITHUB_APP_PERMISSIONS.map(({ label, name, access, tier, reason }) => `${label} | \`${name}\` | ${access} | ${tier} | ${reason}`),
    );
  });

  it('documents every event with its permission, tier and reason', () => {
    expectSameRows(
      tableRows('Events'),
      GITHUB_APP_EVENTS.map(({ label, name, permission, tier, reason }) => `${label} | \`${name}\` | \`${permission}\` | ${tier} | ${reason}`),
    );
  });

  it('explains the guided setup, the relay and the files of a manual setup', () => {
    for (const text of ['## Connect GitHub', 'pan github connect', 'smee.io can read what the events contain', '## Set it up by hand', '`0600`']) {
      expect(page).toContain(text);
    }
    for (const file of ['app-id', 'private-key.pem', 'installation-id', 'webhook-secret', 'smee-url']) expect(page).toContain(`| \`${file}\` |`);
  });

  it('docs.ac1: cites both of GitHub\'s own docs pages and names who can use the App\'s token', () => {
    expect(page).toContain(GITHUB_EVENT_DOCS_URL);
    expect(page).toContain(GITHUB_PERMISSION_DOCS_URL);
    expect(page).toContain("## Who can use the App's token");
  });

  it('docs.ac2: explains the picker, --with and that only a missing required row raises an item', () => {
    for (const text of ['Pick any optional rows', '--with', 'Only a missing **required** row raises a **Needs you** item']) expect(page).toContain(text);
  });

  it('docs.ac3: GITHUB-STATE.md and ARCHITECTURE-CACHING.md name the optional events and never claim one raises an item', () => {
    for (const text of ['workflow_run', 'push', 'issues']) expect(githubState).toContain(text);
    expect(githubState).not.toContain('a Needs-you item with the page that adds it');
    expect(architectureCaching).toContain('optional');
    expect(architectureCaching).not.toContain('the scheduled check raises a Needs-you item when');
  });

  it('docs.ac4: issue-trackers.mdx names the three rows delegation needs', () => {
    for (const text of ['issues:write', '`issues`', 'issue_comment']) expect(issueTrackers).toContain(text);
  });
});
