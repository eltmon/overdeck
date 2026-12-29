/** PAN-7826 WI-4: the check that keeps a dead settings name out of every text. */
import { describe, expect, it } from 'vitest';

import type { SettingsPlace } from '../../../packages/contracts/src/settings-places.js';
import { checkSettingsPaths } from '../../../scripts/lint-settings-paths.mjs';

const PLACES: readonly SettingsPlace[] = [
  { id: 'providers', label: 'Providers' },
  { id: 'provider-google', label: 'Google', parent: 'providers' },
  { id: 'routing', label: 'Model Routing', formerly: ['Roles'] },
];
const PAGE = {
  path: 'src/dashboard/frontend/src/components/Settings/page.tsx',
  text: "settingsPlaceProps('providers'); settingsPlaceProps('routing')",
};
const check = (path: string, text: string, places = PLACES): string[] => checkSettingsPaths({ files: [PAGE, { path, text }], places });

describe('lint-settings-paths (PAN-7826)', () => {
  it('fails on a name that does not exist', () => {
    expect(check('src/lib/a.ts', "const ok = 1;\nconst text = 'Sign in under Settings → Google.';")).toEqual([
      'src/lib/a.ts:2 "Settings → Google": no place "Google" under Settings. Names: packages/contracts/src/settings-places.ts',
    ]);
    expect(check('apps/a.tsx', 'const a = <p>\n  Open Settings &rarr; Providers -&gt; Nope\n</p>;')).toEqual([expect.stringMatching(/^apps\/a\.tsx:2 "Settings → Providers → Nope"/)]);
    expect(check('roles/work.md', 'Line\n\nOpen Settings > Nope now')).toEqual([expect.stringMatching(/^roles\/work\.md:3 /)]);
    expect(check('src/lib/a.ts', "f('in Settings → ' + 'Providers → Nope')")).toHaveLength(1);
    expect(check('src/lib/a.ts', "f('Settings → Providers → Google')")).toEqual([]);
  });

  it('fails when a section is renamed', () => {
    const text = 'const a = `Add it in Settings → Providers (${url})`;';
    expect(check('services/a.ts', text)).toEqual([]);
    const renamed = PLACES.map((place) => (place.id === 'providers' ? { ...place, label: 'Model Providers', formerly: ['Providers'] } : place));
    expect(check('services/a.ts', text, renamed)).toEqual([expect.stringContaining('no place "Providers" under Settings (now "Model Providers")')]);
  });

  it('fails on a former name and on a path that continues in a value', () => {
    expect(check('src/a.ts', "f('Settings → Roles')")).toEqual([expect.stringContaining('(now "Model Routing")')]);
    expect(check('src/a.ts', 'f(`Settings → Providers → ${name}`)')).toEqual([expect.stringContaining('the path continues in a value')]);
  });

  it('fails on a literal path in the frontend', () => {
    const path = 'src/dashboard/frontend/src/components/A.tsx';
    expect(check(path, "f('Settings → Providers')")).toEqual([expect.stringContaining('a literal path in the frontend')]);
    expect(check(path, 'const a = <p>In <SettingsPath to="providers" /></p>;')).toEqual([]);
  });

  it('ignores comments and other products', () => {
    expect(check('src/a.ts', "// Settings → Nope\n/* Settings → Nope */\nf('System Settings → Privacy', 'GitHub > Settings > Tokens');")).toEqual([]);
  });

  it('fails on an unknown or former first name on a page', () => {
    for (const path of ['README.md', 'docs/USAGE.md', 'docs/legal/terms.md', 'configuration/slack.mdx']) {
      expect(check(path, 'Line\n\nOpen Settings → Issue trackers.')).toEqual([
        `${path}:3 "Settings → Issue trackers": no place "Issue trackers" under Settings. Names: packages/contracts/src/settings-places.ts`,
      ]);
    }
    expect(check('configuration/a.mdx', 'Open Settings → Roles.')).toEqual([expect.stringContaining('(now "Model Routing")')]);
  });

  it('accepts a control that the registry does not list on a page', () => {
    expect(check('features/a.mdx', 'Press Settings → Providers → Add a key.')).toEqual([]);
  });

  it('accepts the settings of other products', () => {
    expect(check('configuration/a.mdx', 'Settings → Developer settings, then Settings → API Keys.')).toEqual([]);
    expect(check('docs/THE-CUT.md', 'Settings → project')).toEqual([]);
    expect(check('docs/USAGE.md', 'Settings → project')).toHaveLength(1);
    expect(check('src/a.ts', "f('Settings → API Keys')")).toHaveLength(1);
  });

  it('finds a path in bold text', () => {
    expect(check('features/a.mdx', 'Open **Settings → Issue trackers**.')).toEqual([expect.stringContaining('no place "Issue trackers"')]);
    expect(check('features/a.mdx', 'Open **Settings** → **Nope**.')).toEqual([expect.stringContaining('no place "Nope"')]);
    expect(check('features/a.mdx', '```\nSettings → Providers\n```')).toEqual([]);
  });

  it('fails when a place is not on the page', () => {
    expect(check('src/a.ts', '', [...PLACES, { id: 'lost', label: 'Lost' }])).toEqual([expect.stringContaining('"lost": no element')]);
  });
});
