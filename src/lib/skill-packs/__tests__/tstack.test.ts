/**
 * PAN-6964: the tstack known pack reads as 10 skills with six opt-in.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { KNOWN_PACKS, notAppliedLabels, readPackManifest } from '../adapters.js';

const roots: string[] = [];

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'skill-pack-adapter-'));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

function skillMd(name: string | null, description: string): string {
  return `---\n${name ? `name: ${name}\n` : ''}description: ${description}\n---\n\nBody.\n`;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('KNOWN_PACKS.tstack', () => {
  it('registers tstack as the eltmon fork, pinned, with six opt-in skills', () => {
    expect(KNOWN_PACKS['tstack']).toEqual({
      id: 'tstack',
      displayName: 'tstack',
      author: 'Theo Browne',
      aliases: ['theo', 't3', 't3dotgg', 'tstack'],
      summary: "Theo Browne's PR workflow skills: file, modernize, catch up, and PR comment style.",
      url: 'https://github.com/eltmon/tstack',
      ref: 'b4260d887cf22bd26617cdf86847138577d46414',
      adapter: 'plain',
      optIn: ['full-send', 'full-stop', 'takeover', 'babysit-pr', 'sol-loop', 'council'],
    });
    expect(KNOWN_PACKS['tstack']?.ref).toMatch(/^[0-9a-f]{40}$/);
  });

  it('reads all 10 skills with the known-pack options', async () => {
    const root = fixture({
      'README.md': '# tstack\n',
      LICENSE: 'MIT License\n\nCopyright (c) 2026 Theo Browne\n',
      'skills/babysit-pr/SKILL.md': skillMd('babysit-pr', 'Watch a PR through CI and review.'),
      'skills/babysit-pr/scripts/pr-wait': '#!/usr/bin/env python3\n',
      'skills/catch-up/SKILL.md': skillMd('catch-up', 'Catch up on a branch.'),
      'skills/council/SKILL.md': skillMd('council', 'Get review from three models.'),
      'skills/file-pr/SKILL.md': skillMd('file-pr', 'File a PR.'),
      'skills/full-send/SKILL.md': skillMd('full-send', 'Prove, review, file, babysit and merge.'),
      'skills/full-send/agents/openai.yaml': 'name: full-send\n',
      'skills/full-stop/SKILL.md': skillMd('full-stop', 'Stop before merge.'),
      'skills/full-stop/agents/openai.yaml': 'name: full-stop\n',
      'skills/leaving-pr-comments/SKILL.md': skillMd('leaving-pr-comments', 'Leave PR comments.'),
      'skills/leaving-pr-comments/agents/openai.yaml': 'name: leaving-pr-comments\n',
      'skills/modernize/SKILL.md': skillMd('modernize', 'Modernize a PR.'),
      'skills/modernize/agents/openai.yaml': 'name: modernize\n',
      'skills/sol-loop/SKILL.md': skillMd('sol-loop', 'Review in a loop with Sol.'),
      'skills/takeover/SKILL.md': skillMd('takeover', 'Finish someone else\'s PR.'),
    });
    chmodSync(join(root, 'skills/babysit-pr/scripts/pr-wait'), 0o755);
    const known = KNOWN_PACKS['tstack']!;
    const manifest = await readPackManifest(root, known.adapter ?? 'plain', {
      skillsRoot: known.skillsRoot,
      optIn: known.optIn,
    });
    expect(manifest.skills.map((s) => [s.name, s.dir, s.optIn])).toEqual([
      ['babysit-pr', 'skills/babysit-pr', true],
      ['catch-up', 'skills/catch-up', false],
      ['council', 'skills/council', true],
      ['file-pr', 'skills/file-pr', false],
      ['full-send', 'skills/full-send', true],
      ['full-stop', 'skills/full-stop', true],
      ['leaving-pr-comments', 'skills/leaving-pr-comments', false],
      ['modernize', 'skills/modernize', false],
      ['sol-loop', 'skills/sol-loop', true],
      ['takeover', 'skills/takeover', true],
    ]);
    expect(manifest.license).toBe('MIT');
  });

  it('reports pr-wait and the six opt-in skills as not applied', async () => {
    const root = fixture({
      'README.md': '# tstack\n',
      LICENSE: 'MIT License\n\nCopyright (c) 2026 Theo Browne\n',
      'skills/babysit-pr/SKILL.md': skillMd('babysit-pr', 'Watch a PR through CI and review.'),
      'skills/babysit-pr/scripts/pr-wait': '#!/usr/bin/env python3\n',
      'skills/catch-up/SKILL.md': skillMd('catch-up', 'Catch up on a branch.'),
      'skills/council/SKILL.md': skillMd('council', 'Get review from three models.'),
      'skills/file-pr/SKILL.md': skillMd('file-pr', 'File a PR.'),
      'skills/full-send/SKILL.md': skillMd('full-send', 'Prove, review, file, babysit and merge.'),
      'skills/full-send/agents/openai.yaml': 'name: full-send\n',
      'skills/full-stop/SKILL.md': skillMd('full-stop', 'Stop before merge.'),
      'skills/full-stop/agents/openai.yaml': 'name: full-stop\n',
      'skills/leaving-pr-comments/SKILL.md': skillMd('leaving-pr-comments', 'Leave PR comments.'),
      'skills/leaving-pr-comments/agents/openai.yaml': 'name: leaving-pr-comments\n',
      'skills/modernize/SKILL.md': skillMd('modernize', 'Modernize a PR.'),
      'skills/modernize/agents/openai.yaml': 'name: modernize\n',
      'skills/sol-loop/SKILL.md': skillMd('sol-loop', 'Review in a loop with Sol.'),
      'skills/takeover/SKILL.md': skillMd('takeover', 'Finish someone else\'s PR.'),
    });
    chmodSync(join(root, 'skills/babysit-pr/scripts/pr-wait'), 0o755);
    const known = KNOWN_PACKS['tstack']!;
    const manifest = await readPackManifest(root, known.adapter ?? 'plain', {
      skillsRoot: known.skillsRoot,
      optIn: known.optIn,
    });
    expect(manifest.capabilities.executables).toEqual(['skills/babysit-pr/scripts/pr-wait']);
    expect(manifest.capabilities.agents).toBe(false);
    expect(notAppliedLabels(manifest.capabilities)).toEqual(['executables (1)', 'project-mutating skills (6)']);
  });
});
