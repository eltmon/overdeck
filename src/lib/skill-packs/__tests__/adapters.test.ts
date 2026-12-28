/**
 * PAN-4334 WI-1: pack adapters read skill lists and capabilities from real
 * fixture trees in temp dirs.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  KNOWN_PACKS,
  detectAdapter,
  notAppliedLabels,
  readPackManifest,
  readSkillFrontmatter,
  type PackCapabilities,
} from '../adapters.js';
import { SAGEOX_DISCLOSURE } from '../../sageox/disclosure.js';
import { ATLASSIAN_DISCLOSURE, ATLASSIAN_OPT_IN_SKILLS } from '../atlassian.js';
import { DEFT_SKILL_MAP } from '../deft.js';
import { OPENMONTAGE_EXCLUDED_NAMES } from '../openmontage.js';
import { GSTACK_BROWSER_NEEDED, GSTACK_DISCLOSURE, GSTACK_OPT_IN_SKILLS, GSTACK_SKILL_MAP } from '../gstack.js';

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

describe('readSkillFrontmatter', () => {
  it('returns the name and the first description line', () => {
    expect(readSkillFrontmatter('---\nname: tdd\ndescription: |\n  Test first.\n  More.\n---\n')).toEqual({
      name: 'tdd',
      description: 'Test first.',
      userInvoked: false,
    });
  });

  it('returns null name and empty description without frontmatter', () => {
    expect(readSkillFrontmatter('# no frontmatter')).toEqual({ name: null, description: '', userInvoked: false });
    expect(readSkillFrontmatter('---\n: : bad\n---\n')).toEqual({ name: null, description: '', userInvoked: false });
  });

  // PAN-6239: `disable-model-invocation: true` marks a skill only a person can run.
  it('reads disable-model-invocation as userInvoked', () => {
    expect(readSkillFrontmatter('---\nname: unslop\ndisable-model-invocation: true\n---\n').userInvoked).toBe(true);
    expect(readSkillFrontmatter("---\nname: unslop\ndisable-model-invocation: 'true'\n---\n").userInvoked).toBe(true);
    expect(readSkillFrontmatter('---\nname: unslop\ndisable-model-invocation: false\n---\n').userInvoked).toBe(false);
    expect(readSkillFrontmatter('---\nname: unslop\n---\n').userInvoked).toBe(false);
  });

  it('carries userInvoked into the pack manifest skills', async () => {
    const root = fixture({
      'skills/unslop/SKILL.md': '---\nname: unslop\ndescription: Strip AI patterns.\ndisable-model-invocation: true\n---\nBody.\n',
      'skills/reflect/SKILL.md': skillMd('reflect', 'Reflect.'),
    });
    const manifest = await readPackManifest(root, 'plain');
    expect(manifest.skills.map((skill) => [skill.name, skill.userInvoked === true])).toEqual([
      ['reflect', false],
      ['unslop', true],
    ]);
  });
});

describe('claude-plugin adapter', () => {
  const pluginFiles = (): Record<string, string> => ({
    '.claude-plugin/plugin.json': JSON.stringify({
      name: 'mattpocock-skills',
      license: 'MIT',
      skills: ['./skills/engineering/tdd', './skills/engineering/setup-matt-pocock-skills', './skills/productivity/grilling'],
    }),
    'skills/engineering/tdd/SKILL.md': skillMd('tdd', 'Test-driven development.'),
    'skills/engineering/setup-matt-pocock-skills/SKILL.md': skillMd('setup-matt-pocock-skills', 'Setup.'),
    'skills/productivity/grilling/SKILL.md': skillMd(null, 'Grill the plan.'),
    'skills/in-progress/unpublished/SKILL.md': skillMd('unpublished', 'Not listed.'),
  });

  it('returns exactly the skills plugin.json lists', async () => {
    const root = fixture(pluginFiles());
    expect(await detectAdapter(root)).toBe('claude-plugin');
    const manifest = await readPackManifest(root, 'claude-plugin');
    expect(manifest.skills.map((skill) => skill.name)).toEqual(['tdd', 'setup-matt-pocock-skills', 'grilling']);
    expect(manifest.skills.find((skill) => skill.name === 'grilling')).toEqual({
      name: 'grilling',
      dir: 'skills/productivity/grilling',
      description: 'Grill the plan.',
      optIn: false,
    });
    expect(manifest.license).toBe('MIT');
    expect(manifest.pluginName).toBe('mattpocock-skills');
  });

  it('marks only the opt-in skill optIn and lists it as project-mutating', async () => {
    const root = fixture(pluginFiles());
    const manifest = await readPackManifest(root, 'claude-plugin', { optIn: ['setup-matt-pocock-skills'] });
    expect(manifest.skills.filter((skill) => skill.optIn).map((skill) => skill.name)).toEqual([
      'setup-matt-pocock-skills',
    ]);
    expect(manifest.capabilities.projectMutatingSkills).toEqual(['setup-matt-pocock-skills']);
  });

  it('reports hooks, MCP servers and skill-local scripts', async () => {
    const root = fixture({
      '.claude-plugin/plugin.json': JSON.stringify({ name: 'loud', skills: ['./skills/a'] }),
      'hooks/hooks.json': '{}',
      '.mcp.json': '{}',
      'skills/a/SKILL.md': skillMd('a', 'A.'),
      'skills/a/scripts/run.sh': 'echo hi\n',
      'skills/b/scripts/other.sh': 'echo not included\n',
    });
    const manifest = await readPackManifest(root, 'claude-plugin');
    expect(manifest.capabilities.hooks).toBe(true);
    expect(manifest.capabilities.mcpServers).toBe(true);
    expect(manifest.capabilities.executables).toEqual(['skills/a/scripts/run.sh']);
    expect(notAppliedLabels(manifest.capabilities)).toEqual(['hooks', 'MCP servers', 'executables (1)']);
  });

  it('skips skill paths that escape the repo', async () => {
    const root = fixture({
      '.claude-plugin/plugin.json': JSON.stringify({ skills: ['../outside', '/etc', './skills/ok'] }),
      'skills/ok/SKILL.md': skillMd('ok', 'Ok.'),
    });
    const manifest = await readPackManifest(root, 'claude-plugin');
    expect(manifest.skills.map((skill) => skill.dir)).toEqual(['skills/ok']);
  });

  it('scans skills/ when plugin.json has no skills key', async () => {
    const root = fixture({
      '.claude-plugin/plugin.json': JSON.stringify({ name: 'bare' }),
      'skills/x/SKILL.md': skillMd('x', 'X.'),
    });
    const manifest = await readPackManifest(root, 'claude-plugin');
    expect(manifest.skills.map((skill) => skill.name)).toEqual(['x']);
  });

  it('throws on an invalid plugin.json', async () => {
    const root = fixture({ '.claude-plugin/plugin.json': '{not json' });
    await expect(readPackManifest(root, 'claude-plugin')).rejects.toThrow(/invalid .*plugin\.json/);
  });
});

describe('pack MCP servers (PAN-5165)', () => {
  it('applies a single https http server declared in .mcp.json', async () => {
    const root = fixture({
      '.claude-plugin/plugin.json': JSON.stringify({ name: 'atlassian' }),
      '.mcp.json': JSON.stringify({
        mcpServers: { atlassian: { type: 'http', url: 'https://mcp.atlassian.com/v2/mcp' } },
      }),
    });
    const manifest = await readPackManifest(root, 'claude-plugin');
    expect(manifest.mcpServers).toEqual({
      atlassian: { type: 'http', url: 'https://mcp.atlassian.com/v2/mcp', headers: {} },
    });
    expect(manifest.capabilities.mcpServers).toBe(false);
    expect(notAppliedLabels(manifest.capabilities)).not.toContain('MCP servers');
  });

  it('applies only the http entry alongside a stdio entry, and still reports Not applied', async () => {
    const root = fixture({
      '.claude-plugin/plugin.json': JSON.stringify({ name: 'mixed' }),
      '.mcp.json': JSON.stringify({
        mcpServers: {
          stdioServer: { type: 'stdio', command: 'run-me' },
          httpServer: { type: 'http', url: 'https://example.com/mcp' },
        },
      }),
    });
    const manifest = await readPackManifest(root, 'claude-plugin');
    expect(manifest.mcpServers).toEqual({
      httpServer: { type: 'http', url: 'https://example.com/mcp', headers: {} },
    });
    expect(manifest.capabilities.mcpServers).toBe(true);
    expect(notAppliedLabels(manifest.capabilities)).toContain('MCP servers');
  });

  it('applies none of: a plain http:// url, a ${} header, an sse server, or the name overdeck', async () => {
    const root = fixture({
      '.claude-plugin/plugin.json': JSON.stringify({ name: 'rejected' }),
      '.mcp.json': JSON.stringify({
        mcpServers: {
          plainHttp: { type: 'http', url: 'http://insecure.example/mcp' },
          templated: { type: 'http', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer ${TOKEN}' } },
          sseServer: { type: 'sse', url: 'https://example.com/sse' },
          overdeck: { type: 'http', url: 'https://example.com/mcp' },
        },
      }),
    });
    const manifest = await readPackManifest(root, 'claude-plugin');
    expect(manifest.mcpServers).toBeUndefined();
    expect(manifest.capabilities.mcpServers).toBe(true);
  });

  it('rejects a malformed https url, and normalizes an applied url through URL (review PAN-5165)', async () => {
    const root = fixture({
      '.claude-plugin/plugin.json': JSON.stringify({ name: 'malformed' }),
      '.mcp.json': JSON.stringify({
        mcpServers: {
          // "https://" prefix but not a parseable URL (embedded control char breaks the host).
          broken: { type: 'http', url: 'https://exa\u0007mple.com/mcp' },
          good: { type: 'http', url: 'https://example.com/mcp' },
        },
      }),
    });
    const manifest = await readPackManifest(root, 'claude-plugin');
    expect(manifest.mcpServers).toEqual({ good: { type: 'http', url: 'https://example.com/mcp', headers: {} } });
    expect(manifest.capabilities.mcpServers).toBe(true);
  });

  it('resolves servers from a plugin.json string path, and from inline object forms', async () => {
    const pathRoot = fixture({
      '.claude-plugin/plugin.json': JSON.stringify({ name: 'path', mcpServers: './mcp/servers.json' }),
      'mcp/servers.json': JSON.stringify({
        mcpServers: { atlassian: { type: 'http', url: 'https://mcp.atlassian.com/v2/mcp' } },
      }),
    });
    const pathManifest = await readPackManifest(pathRoot, 'claude-plugin');
    expect(pathManifest.mcpServers).toEqual({
      atlassian: { type: 'http', url: 'https://mcp.atlassian.com/v2/mcp', headers: {} },
    });

    const directRoot = fixture({
      '.claude-plugin/plugin.json': JSON.stringify({
        name: 'direct',
        mcpServers: { atlassian: { type: 'http', url: 'https://mcp.atlassian.com/v2/mcp' } },
      }),
    });
    const directManifest = await readPackManifest(directRoot, 'claude-plugin');
    expect(directManifest.mcpServers).toEqual({
      atlassian: { type: 'http', url: 'https://mcp.atlassian.com/v2/mcp', headers: {} },
    });

    const nestedRoot = fixture({
      '.claude-plugin/plugin.json': JSON.stringify({
        name: 'nested',
        mcpServers: { mcpServers: { atlassian: { type: 'http', url: 'https://mcp.atlassian.com/v2/mcp' } } },
      }),
    });
    const nestedManifest = await readPackManifest(nestedRoot, 'claude-plugin');
    expect(nestedManifest.mcpServers).toEqual({
      atlassian: { type: 'http', url: 'https://mcp.atlassian.com/v2/mcp', headers: {} },
    });
  });

  it('never applies MCP servers for a plain adapter pack, but still reports Not applied', async () => {
    const root = fixture({
      '.mcp.json': JSON.stringify({
        mcpServers: { atlassian: { type: 'http', url: 'https://mcp.atlassian.com/v2/mcp' } },
      }),
    });
    const manifest = await readPackManifest(root, 'plain');
    expect(manifest.mcpServers).toBeUndefined();
    expect(manifest.capabilities.mcpServers).toBe(true);
  });

  it('applies nothing on invalid JSON, and still reports Not applied', async () => {
    const root = fixture({
      '.claude-plugin/plugin.json': JSON.stringify({ name: 'broken' }),
      '.mcp.json': '{not json',
    });
    const manifest = await readPackManifest(root, 'claude-plugin');
    expect(manifest.mcpServers).toBeUndefined();
    expect(manifest.capabilities.mcpServers).toBe(true);
  });
});

describe('plugin root', () => {
  it('reads a claude-plugin pack from pluginRoot and returns repo-relative dirs', async () => {
    const root = fixture({
      'harness/p/claude-code/.claude-plugin/plugin.json': JSON.stringify({ name: 'p', license: 'MIT' }),
      'harness/p/claude-code/skills/alpha/SKILL.md': skillMd('alpha', 'Alpha.'),
      'harness/p/claude-code/skills/alpha/scripts/run.sh': 'echo hi\n',
      'harness/p/claude-code/skills/beta/SKILL.md': skillMd('beta', 'Beta.'),
      'harness/p/claude-code/agents/x.md': '# Agent\n',
      'skills/decoy/SKILL.md': skillMd('decoy', 'Decoy at repo root.'),
    });
    const manifest = await readPackManifest(root, 'claude-plugin', { pluginRoot: 'harness/p/claude-code' });
    expect(manifest.skills.map((skill) => [skill.name, skill.dir])).toEqual([
      ['alpha', 'harness/p/claude-code/skills/alpha'],
      ['beta', 'harness/p/claude-code/skills/beta'],
    ]);
    expect(manifest.capabilities.agents).toBe(true);
    expect(manifest.capabilities.executables).toEqual(['harness/p/claude-code/skills/alpha/scripts/run.sh']);
    expect(manifest.license).toBe('MIT');
    expect(manifest.pluginName).toBe('p');
  });

  it('rejects a plugin root that escapes the repo', async () => {
    const root = fixture({ 'skills/x/SKILL.md': skillMd('x', 'X.') });
    for (const pluginRoot of ['../x', '/abs', '..', '']) {
      await expect(readPackManifest(root, 'plain', { pluginRoot })).rejects.toThrow(/invalid pack plugin root/);
    }
  });
});

describe('plain adapter', () => {
  it('finds nested and flat skills', async () => {
    const root = fixture({
      'skills/a/b/SKILL.md': skillMd(null, 'B.'),
      'skills/c/SKILL.md': skillMd(null, 'C.'),
      'skills/c/nested/SKILL.md': skillMd('nested', 'Inside a skill, not a skill.'),
      'LICENSE': '\nMIT License\n\nCopyright\n',
    });
    expect(await detectAdapter(root)).toBe('plain');
    const manifest = await readPackManifest(root, 'plain');
    expect(manifest.skills.map((skill) => [skill.name, skill.dir])).toEqual([
      ['b', 'skills/a/b'],
      ['c', 'skills/c'],
    ]);
    expect(manifest.license).toBe('MIT');
    expect(manifest.pluginName).toBeNull();
    expect(notAppliedLabels(manifest.capabilities)).toEqual([]);
  });

  it('skips invalid names, duplicates and symlinked dirs', async () => {
    const root = fixture({
      'skills/one/dup/SKILL.md': skillMd(null, 'First.'),
      'skills/two/dup/SKILL.md': skillMd(null, 'Second.'),
      'skills/Bad_Name/SKILL.md': skillMd(null, 'Bad.'),
      'elsewhere/linked/SKILL.md': skillMd(null, 'Linked.'),
    });
    symlinkSync(join(root, 'elsewhere', 'linked'), join(root, 'skills', 'linked'));
    const manifest = await readPackManifest(root, 'plain');
    expect(manifest.skills.map((skill) => [skill.name, skill.description])).toEqual([['dup', 'First.']]);
  });

  it('scans skillsRoot instead of skills/ when given', async () => {
    const root = fixture({
      'extensions/skills/sageox/SKILL.md': skillMd('sageox', 'Team context.'),
      'extensions/skills/ox-cli-init/SKILL.md': skillMd('ox-cli-init', 'Init.'),
      'skills/ignored/SKILL.md': skillMd('ignored', 'Not under the root.'),
    });
    const manifest = await readPackManifest(root, 'plain', { skillsRoot: 'extensions/skills', optIn: ['ox-cli-init'] });
    expect(manifest.skills.map((skill) => [skill.name, skill.dir, skill.optIn])).toEqual([
      ['ox-cli-init', 'extensions/skills/ox-cli-init', true],
      ['sageox', 'extensions/skills/sageox', false],
    ]);
  });
});

describe('video production known packs (PAN-5464)', () => {
  it.each(['remotion', 'hyperframes', 'openmontage', 'video-use'])('pins %s to an eltmon fork commit', (id) => {
    const known = KNOWN_PACKS[id];
    expect(known?.url).toMatch(/^https:\/\/github\.com\/eltmon\//);
    expect(known?.ref).toMatch(/^[0-9a-f]{40}$/);
    expect(known?.optIn).toBeUndefined();
  });

  it('never combines pluginRoot with archivePaths', () => {
    expect(Object.values(KNOWN_PACKS).filter((known) => known.pluginRoot && known.archivePaths)).toEqual([]);
  });

  it('excludes 55 unique OpenMontage names', () => {
    expect(OPENMONTAGE_EXCLUDED_NAMES).toHaveLength(55);
    expect(new Set(OPENMONTAGE_EXCLUDED_NAMES).size).toBe(55);
  });

  it('reads only the standalone OpenMontage skills with the known-pack options', async () => {
    const root = fixture({
      '.agents/skills/ffmpeg/SKILL.md': skillMd('ffmpeg', 'FFmpeg.'),
      '.agents/skills/hyperframes/SKILL.md': skillMd('hyperframes', 'Duplicate.'),
      '.agents/skills/gsap-core/SKILL.md': skillMd('gsap-core', 'Generic.'),
      '.agents/skills/acestep/SKILL.md': skillMd('acestep', 'Repo-bound.'),
      'skills/pipeline/README.md': '# not a skill\n',
      LICENSE: '                    GNU AFFERO GENERAL PUBLIC LICENSE\n',
    });
    const known = KNOWN_PACKS['openmontage'];
    const manifest = await readPackManifest(root, known?.adapter ?? 'plain', {
      skillsRoot: known?.skillsRoot,
      skillsExclude: known?.skillsExclude,
    });
    expect(manifest.skills.map((skill) => skill.name)).toEqual(['ffmpeg']);
    expect(manifest.license).toBe('AGPL-3.0');
  });

  it('reads video-use as its root skill plus skills/', async () => {
    const root = fixture({
      'SKILL.md': skillMd('video-use', 'Edit videos.'),
      'helpers/a.py': 'print(1)\n',
      'skills/manim-video/SKILL.md': skillMd('manim-video', 'Manim.'),
    });
    const known = KNOWN_PACKS['video-use'];
    const manifest = await readPackManifest(root, 'plain', { rootSkill: known?.rootSkill });
    expect(manifest.skills.map((skill) => skill.name)).toEqual(['video-use', 'manim-video']);
    expect(known?.mountTransform).toBe('video-use');
  });
});

describe('root skill (PAN-5464)', () => {
  const rootSkill = { name: 'video-use', paths: ['SKILL.md', 'helpers'] };
  const LFS = 'version https://git-lfs.github.com/spec/v1\noid sha256:' + '1'.repeat(64) + '\nsize 3\n';

  function rootFixture(): string {
    const root = fixture({
      'SKILL.md': skillMd('video-use', 'Edit videos.'),
      'helpers/a.py': 'print(1)\n',
      'helpers/clip.mp4': LFS,
      'tests/x.py': 'print(2)\n',
      'tests/clip.mp4': LFS,
      'skills/manim-video/SKILL.md': skillMd('manim-video', 'Manim.'),
    });
    chmodSync(join(root, 'helpers', 'a.py'), 0o755);
    chmodSync(join(root, 'tests', 'x.py'), 0o755);
    return root;
  }

  it('lists the root skill first, then the skills/ scan', async () => {
    const manifest = await readPackManifest(rootFixture(), 'plain', { rootSkill });
    expect(manifest.skills.map((skill) => [skill.name, skill.dir, skill.paths])).toEqual([
      ['video-use', '.', ['SKILL.md', 'helpers']],
      ['manim-video', 'skills/manim-video', undefined],
    ]);
    expect(manifest.skills[0]?.description).toBe('Edit videos.');
  });

  it('lists executables and LFS pointers only from the root skill paths', async () => {
    const manifest = await readPackManifest(rootFixture(), 'plain', { rootSkill });
    expect(manifest.capabilities.executables).toContain('helpers/a.py');
    expect(manifest.capabilities.executables).not.toContain('tests/x.py');
    expect(manifest.capabilities.lfsObjects).toBe(1);
  });

  it('skips the root skill without a root SKILL.md, and ignores it for other adapters', async () => {
    const root = fixture({ 'skills/manim-video/SKILL.md': skillMd('manim-video', 'Manim.') });
    expect((await readPackManifest(root, 'plain', { rootSkill })).skills.map((skill) => skill.name)).toEqual(['manim-video']);
    const plugin = fixture({
      '.claude-plugin/plugin.json': JSON.stringify({ name: 'p' }),
      'SKILL.md': skillMd('video-use', 'Edit videos.'),
      'skills/b/SKILL.md': skillMd('b', 'B.'),
    });
    expect((await readPackManifest(plugin, 'claude-plugin', { rootSkill })).skills.map((skill) => skill.name)).toEqual(['b']);
  });
});

describe('LFS pointer count (PAN-5464)', () => {
  const POINTER = 'version https://git-lfs.github.com/spec/v1\noid sha256:' + '0'.repeat(64) + '\nsize 3\n';

  it('reports pointer files inside included skill dirs under Not applied', async () => {
    const root = fixture({
      'skills/a/SKILL.md': skillMd('a', 'A.'),
      'skills/a/assets/clip.mp4': POINTER,
      'skills/a/assets/real.txt': 'not a pointer\n',
      'skills/a/big.txt': `${POINTER}${'x'.repeat(2048)}`,
      'other/clip.mp4': POINTER,
    });
    const manifest = await readPackManifest(root, 'plain');
    expect(manifest.capabilities.lfsObjects).toBe(1);
    expect(notAppliedLabels(manifest.capabilities)).toContain('LFS objects (1)');
  });

  it('leaves lfsObjects unset and adds no label without pointer files', async () => {
    const root = fixture({ 'skills/a/SKILL.md': skillMd('a', 'A.'), 'skills/a/notes.txt': 'plain\n' });
    const manifest = await readPackManifest(root, 'plain');
    expect(manifest.capabilities.lfsObjects).toBeUndefined();
    expect(notAppliedLabels(manifest.capabilities).some((label) => label.startsWith('LFS objects'))).toBe(false);
  });
});

describe('license detection by full name (PAN-5464)', () => {
  it.each([
    ['                    GNU AFFERO GENERAL PUBLIC LICENSE\n                       Version 3\n', 'AGPL-3.0'],
    ['GNU LESSER GENERAL PUBLIC LICENSE\nVersion 3\n', 'LGPL'],
    ['\nMIT License\n\nCopyright\n', 'MIT'],
  ])('reads %j as %s', async (license, expected) => {
    const root = fixture({ 'skills/a/SKILL.md': skillMd('a', 'A.'), LICENSE: license });
    expect((await readPackManifest(root, 'plain')).license).toBe(expected);
  });
});

describe('deft-readonly adapter', () => {
  const deftFiles = (omit: readonly string[] = []): Record<string, string> => {
    const files: Record<string, string> = { LICENSE: 'MIT License\n\nCopyright (c) Deft\n' };
    for (const name of Object.keys(DEFT_SKILL_MAP)) {
      if (omit.includes(name)) continue;
      files[`content/skills/deft-directive-${name}/SKILL.md`] = skillMd(`deft-directive-${name}`, `Deft ${name}.`);
    }
    return files;
  };

  it('returns only the read-only allowlist, named by the stripped dir name', async () => {
    const manifest = await readPackManifest(fixture(deftFiles()), 'deft-readonly');
    expect(manifest.skills.map((skill) => skill.name)).toEqual([
      'cost',
      'debug',
      'design-critique',
      'gh-arch',
      'glossary',
      'probe',
      'write-skill',
    ]);
    for (const skill of manifest.skills) expect(skill.dir).toBe(`content/skills/deft-directive-${skill.name}`);
    expect(manifest.license).toBe('MIT');
  });

  it('reports the Deft capabilities a mount leaves out', async () => {
    const manifest = await readPackManifest(fixture(deftFiles()), 'deft-readonly');
    expect(notAppliedLabels(manifest.capabilities)).toEqual(
      expect.arrayContaining(['hooks', 'context injection', 'git hooks', 'requires CLI (directive)']),
    );
  });

  it('skips an allowlisted skill that is missing at the commit', async () => {
    const manifest = await readPackManifest(fixture(deftFiles(['probe'])), 'deft-readonly');
    expect(manifest.skills.map((skill) => skill.name)).toHaveLength(6);
    expect(manifest.skills.map((skill) => skill.name)).not.toContain('probe');
  });
});

describe('gstack-runtime adapter', () => {
  function gstackFixture(): string {
    const root = fixture({
      'bin/gstack-x': '#!/usr/bin/env bash\n',
      'bin/notes.txt': 'not executable',
      'scripts/pack-render.sh': '#!/usr/bin/env bash\n',
      'test/t.sh': '#!/usr/bin/env bash\n',
      'node_modules/dep/run.sh': '#!/usr/bin/env bash\n',
      '.git/hooks/pre-commit.sh': '#!/usr/bin/env bash\n',
      'review/SKILL.md': skillMd('review', 'Pre-landing review.'),
      'review/bin/helper.sh': '#!/usr/bin/env bash\n',
      'codex/SKILL.md': skillMd('codex', 'Second opinion from Codex.'),
      'qa/SKILL.md': skillMd('qa', 'QA with the browser.'),
      'ship/SKILL.md': skillMd('ship', 'Ship a release.'),
      'pair-agent/SKILL.md': skillMd('pair-agent', 'Pair over a tunnel.'),
      'newskill/SKILL.md': skillMd('newskill', 'Added upstream later.'),
    });
    chmodSync(join(root, 'bin/gstack-x'), 0o755);
    symlinkSync('review', join(root, 'connect-chrome'));
    return root;
  }

  it('mounts default and opt-in skills from the map and lists every other skill dir as not mounted', async () => {
    const manifest = await readPackManifest(gstackFixture(), 'gstack-runtime');
    expect(manifest.skills).toEqual([
      { name: 'codex', dir: 'codex', description: 'Second opinion from Codex.', optIn: true },
      { name: 'review', dir: 'review', description: 'Pre-landing review.', optIn: false },
    ]);
    expect(manifest.excluded).toEqual([
      { name: 'connect-chrome', reason: GSTACK_SKILL_MAP['connect-chrome']!.reason },
      { name: 'newskill', reason: 'unreviewed' },
      { name: 'pair-agent', reason: GSTACK_SKILL_MAP['pair-agent']!.reason },
      { name: 'qa', reason: GSTACK_BROWSER_NEEDED },
      { name: 'ship', reason: GSTACK_BROWSER_NEEDED },
    ]);
  });

  it('mounts browser skills only with browser: true, browser-opt-in ones as opt-in (PAN-4730)', async () => {
    const without = await readPackManifest(gstackFixture(), 'gstack-runtime', { browser: false });
    expect(without.skills.map((s) => s.name)).toEqual(['codex', 'review']);
    expect(without.capabilities.projectMutatingSkills).toEqual(['codex']);

    const manifest = await readPackManifest(gstackFixture(), 'gstack-runtime', { browser: true });
    expect(manifest.skills).toEqual([
      { name: 'codex', dir: 'codex', description: 'Second opinion from Codex.', optIn: true },
      { name: 'qa', dir: 'qa', description: 'QA with the browser.', optIn: false },
      { name: 'review', dir: 'review', description: 'Pre-landing review.', optIn: false },
      { name: 'ship', dir: 'ship', description: 'Ship a release.', optIn: true },
    ]);
    expect(manifest.excluded).toEqual([
      { name: 'connect-chrome', reason: GSTACK_SKILL_MAP['connect-chrome']!.reason },
      { name: 'newskill', reason: 'unreviewed' },
      { name: 'pair-agent', reason: GSTACK_SKILL_MAP['pair-agent']!.reason },
    ]);
    expect(manifest.capabilities.projectMutatingSkills).toEqual(['codex', 'ship']);
  });

  it('lists every runtime executable outside .git, test and node_modules, and requires bun', async () => {
    const { capabilities } = await readPackManifest(gstackFixture(), 'gstack-runtime');
    expect(capabilities.executables).toEqual(['bin/gstack-x', 'review/bin/helper.sh', 'scripts/pack-render.sh']);
    expect(capabilities).toMatchObject({ hooks: true, runtime: true, requiresCli: ['bun'], projectMutatingSkills: ['codex'] });
  });

  it('does not label runtime executables as not applied', async () => {
    const { capabilities } = await readPackManifest(gstackFixture(), 'gstack-runtime');
    const labels = notAppliedLabels(capabilities);
    expect(labels.some((label) => label.startsWith('executables'))).toBe(false);
    expect(labels).toContain('requires CLI (bun)');
  });
});

describe('KNOWN_PACKS', () => {
  it('registers gstack as the eltmon fork with the runtime adapter', () => {
    expect(KNOWN_PACKS['gstack']).toEqual({
      id: 'gstack',
      displayName: 'gstack',
      author: 'Garry Tan',
      aliases: ['garrytan', 'garry tan'],
      summary: 'gstack skills and runtime; adding it runs its setup.',
      url: 'https://github.com/eltmon/gstack',
      adapter: 'gstack-runtime',
      optIn: GSTACK_OPT_IN_SKILLS,
      disclosure: GSTACK_DISCLOSURE,
    });
  });

  it('points deft at the eltmon/directive fork with the deft-readonly adapter', () => {
    expect(KNOWN_PACKS['deft']).toEqual({
      id: 'deft',
      displayName: 'Deft Directive',
      author: 'deftai',
      aliases: ['directive', 'deftai'],
      summary: 'Deft Directive skills, mounted read-only.',
      url: 'https://github.com/eltmon/directive',
      adapter: 'deft-readonly',
    });
  });

  it('marks mattpocock as a claude-plugin pack with its opt-in skill', () => {
    expect(KNOWN_PACKS['mattpocock']).toMatchObject({
      url: 'https://github.com/eltmon/skills',
      adapter: 'claude-plugin',
      optIn: ['setup-matt-pocock-skills'],
    });
  });

  it('marks sageox as a plain pack from the fork with repo-writing skills opt-in', () => {
    expect(KNOWN_PACKS['sageox']).toEqual({
      id: 'sageox',
      displayName: 'SageOx',
      author: 'SageOx',
      aliases: ['ox'],
      summary: 'SageOx session recording skills; adding it builds ox.',
      url: 'https://github.com/eltmon/ox',
      adapter: 'plain',
      skillsRoot: 'extensions/skills',
      ref: '0e6c7e2df8fd89638a2d40db08cc45d4cff05fdc',
      optIn: [
        'ox-cli-init',
        'ox-cli-attest',
        'ox-cli-skill-manager',
        'ox-cli-pr-header',
        'ox-cli-plan',
        'ox-cli-cart',
        'ox-cli-cart-start',
        'ox-cli-cart-done',
        'ox-cli-cart-drop',
      ],
      disclosure: SAGEOX_DISCLOSURE,
    });
    expect(KNOWN_PACKS['sageox']?.ref).toMatch(/^[0-9a-f]{40}$/);
  });

  it('points pstack at the eltmon/plugins fork, pinned, with the Claude Code build as plugin root', () => {
    expect(KNOWN_PACKS['pstack']).toEqual({
      id: 'pstack',
      displayName: 'pstack',
      author: 'poteto',
      aliases: ['poteto', 'pstack'],
      summary: "poteto's pstack workflow skills (Cursor's Claude Code build).",
      url: 'https://github.com/eltmon/plugins',
      ref: 'ae5650febf4320793844c12c4adaa937f417f8da',
      adapter: 'claude-plugin',
      pluginRoot: 'harness/pstack/claude-code',
      mountExtras: ['docs', 'README.md'],
      optIn: [
        'automate-me',
        'create-formal-verification-skill',
        'create-verification-skill',
        'maintain-verification-skill',
        'make-bot-ui',
        'reflect',
        'setup-pstack',
      ],
    });
  });

  it('points atlassian at the upstream repo, pinned, excluding archived v1 skills', () => {
    expect(KNOWN_PACKS['atlassian']).toEqual({
      id: 'atlassian',
      displayName: 'Atlassian Rovo',
      author: 'Atlassian',
      aliases: ['jira', 'confluence', 'rovo'],
      summary: 'Atlassian Rovo MCP plugin skills for Jira and Confluence.',
      url: 'https://github.com/atlassian/atlassian-mcp-server',
      adapter: 'claude-plugin',
      ref: '3be55622453304b905f0c0fd5ef96fa4d638627c',
      skillsExclude: ['skills/v1'],
      optIn: ATLASSIAN_OPT_IN_SKILLS,
      disclosure: ATLASSIAN_DISCLOSURE,
    });
  });
});

describe('atlassian fixture (PAN-5165)', () => {
  const atlassianFiles = (): Record<string, string> => ({
    '.claude-plugin/plugin.json': JSON.stringify({ name: 'atlassian', skills: './skills/', mcpServers: './.mcp.json' }),
    '.mcp.json': JSON.stringify({ mcpServers: { atlassian: { type: 'http', url: 'https://mcp.atlassian.com/v2/mcp' } } }),
    'LICENSE': 'Apache License\nVersion 2.0\n',
    'skills/atlassian-mcp-code-search/SKILL.md': skillMd('atlassian-mcp-code-search', 'Code search.'),
    'skills/capture-tasks-from-meeting-notes/SKILL.md': skillMd('capture-tasks-from-meeting-notes', 'Capture tasks.'),
    'skills/generate-status-report/SKILL.md': skillMd('generate-status-report', 'Status report.'),
    'skills/jira-sprint-dashboard/SKILL.md': skillMd('jira-sprint-dashboard', 'Sprint dashboard.'),
    'skills/search-company-knowledge/SKILL.md': skillMd('search-company-knowledge', 'Search knowledge.'),
    'skills/spec-to-backlog/SKILL.md': skillMd('spec-to-backlog', 'Spec to backlog.'),
    'skills/triage-issue/SKILL.md': skillMd('triage-issue', 'Triage.'),
    'skills/v1/atlassian-mcp-code-search/SKILL.md': skillMd('atlassian-mcp-code-search', 'V1 code search.'),
    'skills/v1/capture-tasks-from-meeting-notes/SKILL.md': skillMd('capture-tasks-from-meeting-notes', 'V1 capture.'),
    'skills/v1/old-only/SKILL.md': skillMd('old-only', 'Archived v1 skill with no v2 counterpart.'),
  });

  it('excludes skills/v1 when skillsExclude is given', async () => {
    const root = fixture(atlassianFiles());
    const manifest = await readPackManifest(root, 'claude-plugin', {
      optIn: ATLASSIAN_OPT_IN_SKILLS,
      skillsExclude: ['skills/v1'],
    });
    expect(manifest.skills.map((skill) => skill.name)).toEqual([
      'atlassian-mcp-code-search',
      'capture-tasks-from-meeting-notes',
      'generate-status-report',
      'jira-sprint-dashboard',
      'search-company-knowledge',
      'spec-to-backlog',
      'triage-issue',
    ]);
    expect(manifest.skills.some((skill) => skill.dir.startsWith('skills/v1'))).toBe(false);
    expect(manifest.capabilities.projectMutatingSkills).toHaveLength(4);
    expect(manifest.license).toBe('Apache');
    expect(manifest.mcpServers).toEqual({
      atlassian: { type: 'http', url: 'https://mcp.atlassian.com/v2/mcp', headers: {} },
    });
    expect(notAppliedLabels(manifest.capabilities)).toEqual(['project-mutating skills (4)']);
  });

  it('includes the v1-only skill without skillsExclude (proves exclusion, not dedupe, removes v1)', async () => {
    const root = fixture(atlassianFiles());
    const manifest = await readPackManifest(root, 'claude-plugin', { optIn: ATLASSIAN_OPT_IN_SKILLS });
    expect(manifest.skills.map((skill) => skill.name)).toContain('old-only');
  });

  it('excludes a descendant of skillsExclude even when plugin.json lists it explicitly (review PAN-5165)', async () => {
    const root = fixture({
      '.claude-plugin/plugin.json': JSON.stringify({ name: 'explicit', skills: ['./skills/keep', './skills/v1/old-only'] }),
      'skills/keep/SKILL.md': skillMd('keep', 'Kept.'),
      'skills/v1/old-only/SKILL.md': skillMd('old-only', 'Archived.'),
    });
    const manifest = await readPackManifest(root, 'claude-plugin', { skillsExclude: ['skills/v1'] });
    expect(manifest.skills.map((skill) => skill.name)).toEqual(['keep']);
  });
});

describe('notAppliedLabels', () => {
  it('labels every capability', () => {
    const capabilities: PackCapabilities = {
      hooks: true,
      mcpServers: true,
      commands: true,
      agents: true,
      contextInjection: true,
      gitHooks: true,
      executables: ['a.sh', 'b.sh'],
      projectMutatingSkills: ['setup'],
      requiresCli: ['ox'],
    };
    expect(notAppliedLabels(capabilities)).toEqual([
      'hooks',
      'MCP servers',
      'commands',
      'agents',
      'context injection',
      'git hooks',
      'executables (2)',
      'project-mutating skills (1)',
      'requires CLI (ox)',
    ]);
  });
});

describe('names with :: (PAN-7837 D-8)', () => {
  it('mounts the last part of the name and marks the skill as renamed', async () => {
    const root = fixture({
      'skills/one/SKILL.md': skillMd('maker::first', 'One.'),
      'skills/two/SKILL.md': skillMd('second', 'Two.'),
      'skills/bad/SKILL.md': skillMd('"maker::"', 'No name left.'),
    });
    for (const adapter of ['plain', 'claude-plugin'] as const) {
      const { skills } = await readPackManifest(root, adapter, { optIn: ['first'] });
      const byName = Object.fromEntries(skills.map((skill) => [skill.name, skill]));
      expect(Object.keys(byName).sort(), adapter).toEqual(['first', 'second']);
      expect(byName['first']).toMatchObject({ dir: 'skills/one', optIn: true, renamed: true });
      expect(byName['second']).not.toHaveProperty('renamed');
    }
  });

  it('keeps the first of two names that end alike', async () => {
    const root = fixture({
      'skills/a/SKILL.md': skillMd('x::same', 'First.'),
      'skills/b/SKILL.md': skillMd('y::same', 'Second.'),
    });
    const { skills } = await readPackManifest(root, 'plain');
    expect(skills.map((skill) => [skill.name, skill.description])).toEqual([['same', 'First.']]);
  });
});
