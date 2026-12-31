import { mkdirSync, mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const originalCwd = process.cwd();
const originalOverdeckHome = process.env.OVERDECK_HOME;
let root: string;
let home: string;
let alpha: string;
let beta: string;
let cwd: string;

const review = (model: string, effort: string): string =>
  `roles:\n  review:\n    model: ${model}\n    effort: ${effort}\n`;

function gitFolder(name: string, yaml?: string): string {
  const dir = join(root, name);
  mkdirSync(join(dir, '.git'), { recursive: true });
  if (yaml !== undefined) writeFileSync(join(dir, '.pan.yaml'), yaml, 'utf8');
  return dir;
}

describe('loadProjectConfigSync (PAN-8154)', () => {
  beforeEach(() => {
    vi.resetModules();
    root = mkdtempSync(join(tmpdir(), 'pan-8154-config-'));
    home = join(root, 'home');
    mkdirSync(home);
    writeFileSync(join(home, 'config.yaml'), review('claude-opus-5-5', 'low'), 'utf8');
    alpha = gitFolder('alpha', review('claude-sonnet-4-6', 'medium'));
    beta = gitFolder('beta', review('claude-haiku-4-5', 'high'));
    cwd = gitFolder('cwd', review('claude-opus-4-6', 'max'));
    process.env.OVERDECK_HOME = home;
    process.chdir(cwd);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    if (originalOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalOverdeckHome;
    rmSync(root, { recursive: true, force: true });
  });

  it("reads each project's own file when two projects alternate", async () => {
    const { loadProjectConfigSync } = await import('../../config-yaml.js');
    const before = process.cwd();

    for (let round = 0; round < 2; round += 1) {
      expect(loadProjectConfigSync(alpha).config.roles.review).toMatchObject({ model: 'claude-sonnet-4-6', effort: 'medium' });
      expect(loadProjectConfigSync(beta).config.roles.review).toMatchObject({ model: 'claude-haiku-4-5', effort: 'high' });
    }
    expect(loadProjectConfigSync(alpha)).toBe(loadProjectConfigSync(alpha));
    expect(process.cwd()).toBe(before);
  });

  it('leaves loadConfigSync alone, and clearConfigCache clears both', async () => {
    const { __setConfigStatCooldownMsForTests, clearConfigCache, loadConfigSync, loadProjectConfigSync } = await import('../../config-yaml.js');
    __setConfigStatCooldownMsForTests(60_000);

    const project = loadProjectConfigSync(alpha);
    const own = loadConfigSync();
    expect(own.config.roles.review).toMatchObject({ model: 'claude-opus-4-6', effort: 'max' });
    expect(loadProjectConfigSync(alpha)).toBe(project);
    expect(loadConfigSync()).toBe(own);

    writeFileSync(join(alpha, '.pan.yaml'), review('claude-haiku-4-5', 'low'), 'utf8');
    writeFileSync(join(cwd, '.pan.yaml'), review('claude-sonnet-4-6', 'low'), 'utf8');
    clearConfigCache();
    expect(loadProjectConfigSync(alpha).config.roles.review).toMatchObject({ model: 'claude-haiku-4-5', effort: 'low' });
    expect(loadConfigSync().config.roles.review).toMatchObject({ model: 'claude-sonnet-4-6', effort: 'low' });
  });

  it('reads only the global layer without a project folder', async () => {
    const { loadProjectConfigSync } = await import('../../config-yaml.js');

    expect(loadProjectConfigSync(null).config.roles.review).toMatchObject({ model: 'claude-opus-5-5', effort: 'low' });
  });

  it('reads a project folder that is not a git repository', async () => {
    const poly = join(root, 'poly');
    mkdirSync(poly);
    writeFileSync(join(poly, '.pan.yaml'), review('claude-haiku-4-5', 'medium'), 'utf8');
    const { loadProjectConfigSync } = await import('../../config-yaml.js');

    expect(loadProjectConfigSync(poly).config.roles.review).toMatchObject({ model: 'claude-haiku-4-5', effort: 'medium' });
  });

  it('reads the file of the git root above a folder without a file of its own', async () => {
    const sub = join(alpha, 'packages', 'one');
    mkdirSync(sub, { recursive: true });
    const { loadProjectConfigSync } = await import('../../config-yaml.js');

    expect(loadProjectConfigSync(sub).config.roles.review).toMatchObject({ model: 'claude-sonnet-4-6', effort: 'medium' });
  });

  it('drops operator-only keys', async () => {
    writeFileSync(join(home, 'config.yaml'), 'claude:\n  permissionMode: auto\n', 'utf8');
    writeFileSync(join(alpha, '.pan.yaml'), [
      'security:',
      '  semgrep:',
      '    enabled: true',
      'mcp:',
      '  public:',
      '    enabled: true',
      'agents:',
      '  isolation:',
      '    enabled: false',
      'models:',
      '  providers:',
      '    anthropic:',
      '      enabled: true',
      '      harness: pi',
      'claude:',
      '  permissionMode: bypass',
      'codex:',
      '  permissionMode: full-access',
      '  transport: tui',
      '',
    ].join('\n'), 'utf8');
    const { loadProjectConfigSync } = await import('../../config-yaml.js');

    const { config } = loadProjectConfigSync(alpha);
    const { config: global } = loadProjectConfigSync(null);
    // Nothing but the key next to a dropped one reaches the config, `agents.isolation` included.
    expect(global.codex.transport).not.toBe('tui');
    expect(config).toStrictEqual({ ...global, codex: { ...global.codex, transport: 'tui' } });
  });

  it('sees a changed file and a switch from .overdeck.yaml to .pan.yaml', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const stamp = new Date('2026-01-01T00:00:00Z');
    const legacy = join(alpha, '.overdeck.yaml');
    const current = join(alpha, '.pan.yaml');
    unlinkSync(current);
    writeFileSync(legacy, review('claude-sonnet-4-6', 'low'), 'utf8');
    utimesSync(legacy, stamp, stamp);
    const { loadProjectConfigSync } = await import('../../config-yaml.js');
    expect(loadProjectConfigSync(alpha).config.roles.review?.effort).toBe('low');

    // The same mtime: only the path tells the two files apart.
    writeFileSync(current, review('claude-sonnet-4-6', 'medium'), 'utf8');
    utimesSync(current, stamp, stamp);
    expect(loadProjectConfigSync(alpha).config.roles.review?.effort).toBe('medium');

    writeFileSync(current, review('claude-sonnet-4-6', 'high'), 'utf8');
    const later = new Date('2026-01-01T00:01:00Z');
    utimesSync(current, later, later);
    expect(loadProjectConfigSync(alpha).config.roles.review?.effort).toBe('high');
    stderr.mockRestore();
  });
});
