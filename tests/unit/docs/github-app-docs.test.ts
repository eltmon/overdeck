/** PAN-6896: configuration/github-app.mdx shows exactly the permissions and events of the one list. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GITHUB_APP_EVENTS, GITHUB_APP_PERMISSIONS } from '../../../src/lib/github-app-requirements.js';

const page = readFileSync(resolve(import.meta.dirname, '../../../configuration/github-app.mdx'), 'utf8');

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
});
