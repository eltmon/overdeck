import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readTeamLinks, removeTeamLink, setTeamLink, teamLinksPath, type TeamLink } from '../../../../src/lib/teams/team-links.js';

const originalOverdeckHome = process.env.OVERDECK_HOME;
let testHome: string;

const LINK: TeamLink = { orgId: 'org-1', projectId: 'proj-1', linkedAt: '2026-12-01T00:00:00.000Z' };

describe('team links (PAN-2608 local link door)', () => {
  beforeEach(() => {
    testHome = mkdtempSync(join(tmpdir(), 'overdeck-team-links-'));
    process.env.OVERDECK_HOME = testHome;
  });

  afterEach(() => {
    rmSync(testHome, { recursive: true, force: true });
    if (originalOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalOverdeckHome;
  });

  it('reads {} when the file is absent and creates no file', async () => {
    expect(await readTeamLinks()).toEqual({});
    expect(existsSync(teamLinksPath())).toBe(false);
  });

  it('setTeamLink writes { v: 1, links } with mode 0600 and replaces an existing link', async () => {
    await setTeamLink('overdeck', LINK);
    expect(JSON.parse(readFileSync(teamLinksPath(), 'utf8'))).toEqual({ v: 1, links: { overdeck: LINK } });
    if (process.platform !== 'win32') expect(statSync(teamLinksPath()).mode & 0o777).toBe(0o600);
    const moved = { ...LINK, projectId: 'proj-2' };
    await setTeamLink('overdeck', moved);
    expect(await readTeamLinks()).toEqual({ overdeck: moved });
  });

  it('a corrupt file rejects with an Error naming the path and is left unchanged, by reads and by writes', async () => {
    writeFileSync(teamLinksPath(), '{ not json');
    await expect(readTeamLinks()).rejects.toThrow(teamLinksPath());
    await expect(setTeamLink('overdeck', LINK)).rejects.toThrow(teamLinksPath());
    await expect(removeTeamLink('overdeck')).rejects.toThrow(teamLinksPath());
    expect(readFileSync(teamLinksPath(), 'utf8')).toBe('{ not json');

    writeFileSync(teamLinksPath(), JSON.stringify({ v: 1, links: { overdeck: { orgId: 'o' } } }));
    await expect(readTeamLinks()).rejects.toThrow(/unexpected shape/);
  });

  it('removeTeamLink returns true then false and keeps the other links', async () => {
    const other = { ...LINK, orgId: 'org-2' };
    await setTeamLink('overdeck', LINK);
    await setTeamLink('docs', other);
    expect(await removeTeamLink('overdeck')).toBe(true);
    expect(await removeTeamLink('overdeck')).toBe(false);
    expect(await readTeamLinks()).toEqual({ docs: other });
  });

  it('concurrent writes in one process keep every link', async () => {
    await Promise.all(['a', 'b', 'c', 'd'].map((key) => setTeamLink(key, { ...LINK, projectId: `proj-${key}` })));
    expect(Object.keys(await readTeamLinks()).sort()).toEqual(['a', 'b', 'c', 'd']);
  });
});
