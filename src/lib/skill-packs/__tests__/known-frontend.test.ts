/**
 * PAN-7837: the frontend packs. The fixtures are written by hand in the shape of the makers'
 * repositories; no text of a maker is copied here.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { KNOWN_PACKS, readPackManifest, type PackManifest } from '../adapters.js';
import { KNOWN_PACK_GROUPS } from '../groups.js';
import { FRONTEND_PACKS, KNOWN_PACK_NOTES } from '../known-frontend.js';

const roots: string[] = [];

function readFixture(id: string, files: Record<string, string>): Promise<PackManifest> {
  const root = mkdtempSync(join(tmpdir(), 'known-frontend-'));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  const { adapter, optIn, skillsRoot, mcpServers, licenseNote } = KNOWN_PACKS[id]!;
  return readPackManifest(root, adapter!, { optIn, skillsRoot, mcpServers, licenseNote });
}

const skillFiles = (names: readonly string[]): Record<string, string> =>
  Object.fromEntries(names.map((name) => [`skills/${name}/SKILL.md`, `---\nname: ${name}\ndescription: Fixture ${name}.\n---\n`]));

const optInNames = (manifest: PackManifest): string[] => manifest.skills.filter((skill) => skill.optIn).map((skill) => skill.name).sort();

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('frontend packs', () => {
  it('pins every git pack to a full commit of its maker and registers it as a known pack', () => {
    for (const [id, pack] of Object.entries(FRONTEND_PACKS)) {
      expect(KNOWN_PACKS[id], id).toBe(pack);
      expect(pack.id).toBe(id);
      if (pack.adapter === 'npm-packages') expect(pack.url, id).toBe('npm:@tanstack/*');
      else expect(pack.ref, id).toMatch(/^[0-9a-f]{40}$/);
      expect(pack.author, id).toBeTruthy();
      expect(pack.disclosure, id).toBeTruthy();
    }
    expect(KNOWN_PACKS['vite']).toMatchObject({ url: 'https://github.com/antfu/skills', ref: '33347c73b1227a4e15ee653fc4d617ac2e820b86' });
    expect(KNOWN_PACKS['motion']).toMatchObject({
      url: 'https://github.com/motiondivision/ai-kit',
      ref: '293de53a125d2f1626a5a315fe33d99b0b5349a6',
    });
    expect(KNOWN_PACK_GROUPS['frontend']).toEqual(Object.keys(FRONTEND_PACKS));
  });

  it('extracts only the vite and vitest skills and leaves vitest opt-in', async () => {
    expect(KNOWN_PACKS['vite']?.archivePaths).toEqual(['skills/vite', 'skills/vitest']);
    const manifest = await readFixture('vite', { ...skillFiles(['vite', 'vitest']), 'LICENSE.md': 'MIT License\n' });
    expect(manifest.skills.map((skill) => skill.name)).toEqual(['vite', 'vitest']);
    expect(optInNames(manifest)).toEqual(['vitest']);
    expect(manifest.license).toBe('MIT');
    expect(manifest.mcpServers).toBeUndefined();
  });

  it('declares the free Motion server, notes the license and leaves the Motion+ skills opt-in', async () => {
    const manifest = await readFixture(
      'motion',
      skillFiles(['add-component', 'animate', 'css-spring', 'docs', 'performance-audit', 'transition-preview', 'upgrade']),
    );
    expect(manifest.skills).toHaveLength(7);
    expect(optInNames(manifest)).toEqual(['css-spring', 'performance-audit', 'transition-preview']);
    expect(manifest.mcpServers).toEqual({ motion: { type: 'http', url: 'https://mcp.motion.dev', headers: {} } });
    expect(manifest.license).toBe('MIT, stated in packages/motion-ai/package.json (no LICENSE file)');
  });

  it('lists the Stitch skills without their prefix, four of them opt-in, and the v2 server', async () => {
    const skill = (name: string) => `---\nname: ${name}\ndescription: Fixture.\n---\n`;
    const manifest = await readFixture('stitch', {
      'plugins/stitch-design/skills/generate-design/SKILL.md': skill('stitch::generate-design'),
      'plugins/stitch-design/skills/upload-to-stitch/SKILL.md': skill('stitch::upload-to-stitch'),
      'plugins/stitch-build/skills/remotion/SKILL.md': skill('remotion'),
      'plugins/stitch-build/skills/shadcn-ui/SKILL.md': skill('shadcn-ui'),
      'plugins/stitch-utilities/skills/stitch-loop/SKILL.md': skill('stitch-loop'),
      LICENSE: 'Apache License\n',
    });
    expect(manifest.skills.map((entry) => entry.name).sort()).toEqual(['generate-design', 'remotion', 'shadcn-ui', 'stitch-loop', 'upload-to-stitch']);
    expect(optInNames(manifest)).toEqual(['remotion', 'shadcn-ui', 'stitch-loop', 'upload-to-stitch']);
    expect(manifest.mcpServers).toEqual({ stitch: { type: 'http', url: 'https://stitch.googleapis.com/mcp/v2', headers: {} } });
    expect(manifest.license).toBe('Apache');
  });

  it('prefers a license file over the note', async () => {
    const manifest = await readFixture('motion', { ...skillFiles(['animate']), LICENSE: 'Apache License\n' });
    expect(manifest.license).toBe('Apache');
  });

  it('keeps a note only for a tool without a known pack', () => {
    expect(KNOWN_PACK_NOTES.flatMap((note) => note.names)).toEqual(expect.arrayContaining(['tailwindcss', 'radix-ui']));
    for (const note of KNOWN_PACK_NOTES) for (const name of note.names) expect(Object.keys(KNOWN_PACKS)).not.toContain(name);
  });
});
