/** PAN-7837 WI-4: confirming npm package packs, and what a launch mounts of them. Real registry, catalogue and mount in a temp home. */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { home } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'npm-pack-home-'));
  process.env.OVERDECK_HOME = dir;
  return { home: dir };
});
vi.mock('../../deft/issue-pipeline.js', () => ({ readIssuePipeline: async () => 'overdeck' }));

import { applyConversationSkills } from '../../overdeck/conversation-skill-apply.js';
import type { LegacyConversation } from '../../overdeck/conversations.js';
import { resolveConversationSkillFlags } from '../../skill-overrides/conversation-flags.js';
import { applyClaudePacks, resolveLaunchPackSelection } from '../../skill-overrides/launch.js';
import { listPackCatalog } from '../../skill-overrides/catalog.js';
import { setSkillOverride } from '../../skill-overrides/store.js';
import { addPackagePack, listAvailablePacks, previewPackagePack } from '../known.js';
import { confirmPackagePack, listProjectPackages, packageRootFor, resolvePackagePack, syncPackagePack, type PackagePackRef } from '../npm-pack.js';
import { addPack, getPack, MAX_CONFIRMED_HASHES, packExtractDir, packUpdateAvailable, syncPack, updatePack } from '../sources.js';

const roots = realpathSync(mkdtempSync(join(tmpdir(), 'npm-pack-projects-')));
const one = { key: 'one', root: join(roots, 'one') };
const two = { key: 'two', root: join(roots, 'two') };
const yes = async () => true;
const TANSTACK: PackagePackRef = { id: 'tanstack', url: 'npm:@tanstack/*', pattern: '@tanstack/*' };

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** `root` names and installs @tanstack/react-thing with one skill of the given text, and @tanstack/bare without one. */
function project(root: string, text: string, version = '1.0.0'): void {
  write(join(root, 'package.json'), JSON.stringify({ dependencies: { '@tanstack/react-thing': '*', '@tanstack/bare': '*' } }));
  const dir = join(root, 'node_modules/@tanstack/react-thing');
  write(join(dir, 'package.json'), JSON.stringify({ name: '@tanstack/react-thing', version, license: 'MIT' }));
  write(join(dir, 'skills/state/SKILL.md'), `---\nname: state\ndescription: State\n---\n${text}\n`);
  write(join(root, 'node_modules/@tanstack/bare/package.json'), '{"name":"@tanstack/bare","version":"5.0.0"}');
}

const launch = (cwd: string) => resolveLaunchPackSelection({ cwd });
const warning = (target: string) =>
  `[launcher] WARNING: skill pack tanstack not loaded: its npm packages changed or are not installed; review them with pan skills pack update tanstack ${target}`;

beforeEach(() => {
  for (const path of ['config.yaml', 'packs']) rmSync(join(home, path), { recursive: true, force: true });
  rmSync(roots, { recursive: true, force: true });
  for (const { root } of [one, two]) mkdirSync(join(root, '.git'), { recursive: true });
  write(join(home, 'projects.yaml'), `projects:\n  one:\n    name: One\n    path: ${one.root}\n  two:\n    name: Two\n    path: ${two.root}\n`);
});
afterAll(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(roots, { recursive: true, force: true });
});

describe('resolvePackagePack', () => {
  it('names known packs, new packs and nothing for a git pack', async () => {
    expect(await resolvePackagePack('tanstack')).toEqual(TANSTACK);
    expect(await resolvePackagePack('npm:@tanstack/*')).toEqual(TANSTACK);
    expect(await resolvePackagePack('npm:@Vueuse/skills')).toMatchObject({ id: 'npm-vueuse-skills', pattern: '@Vueuse/skills' });
    expect(await resolvePackagePack('vite')).toBeNull();
    for (const bad of ['npm:', 'npm:../x', 'npm:*', 'npm:@a/b/c']) await expect(resolvePackagePack(bad)).rejects.toMatchObject({ code: 'bad-id' });
  });
});

describe('confirmPackagePack', () => {
  it('previews the packages and writes only after the confirmation', async () => {
    project(one.root, 'First.');
    const declined = await confirmPackagePack(TANSTACK, one, async () => false);
    expect(declined).toMatchObject({ written: false, upToDate: false });
    expect(declined.preview.packages).toEqual({
      project: 'one',
      loaded: [{ name: '@tanstack/react-thing', version: '1.0.0', license: 'MIT', skills: ['react-thing-state'] }],
      broughtAlong: [],
      withoutSkills: [{ name: '@tanstack/bare', version: '5.0.0', license: null }],
      refused: [],
    });
    expect(await getPack('tanstack')).toBeNull();

    const { preview } = await confirmPackagePack(TANSTACK, one, yes);
    expect(await getPack('tanstack')).toEqual({
      id: 'tanstack', url: 'npm:@tanstack/*', ref: 'installed', commit: preview.commit, adapter: 'npm-packages', projects: { one: [preview.commit] },
    });
    // Nothing is on until the pack is turned on.
    expect((await launch(one.root)).selection.packs).toEqual([]);
    const ask = vi.fn(yes);
    expect(await confirmPackagePack(TANSTACK, one, ask)).toMatchObject({ written: false, upToDate: true });
    expect(ask).not.toHaveBeenCalled();
  });

  it('extends the entry for a second project and shows what changed in the first', async () => {
    project(one.root, 'First.');
    project(two.root, 'Second.');
    const a = (await confirmPackagePack(TANSTACK, one, yes)).preview.commit;
    const b = (await confirmPackagePack(TANSTACK, two, yes)).preview.commit;
    expect((await getPack('tanstack'))?.projects).toEqual({ one: [a], two: [b] });
    project(one.root, 'Changed.');
    const update = (await confirmPackagePack(TANSTACK, one, yes)).preview;
    expect(update).toMatchObject({ previousCommit: a, diff: { added: [], removed: [], changed: ['react-thing-state'] } });
    expect(await getPack('tanstack')).toMatchObject({ commit: update.commit, projects: { one: [update.commit, a], two: [b] } });
    for (let i = 0; i < MAX_CONFIRMED_HASHES; i++) {
      project(one.root, `Text ${i}.`);
      await confirmPackagePack(TANSTACK, one, yes);
    }
    expect((await getPack('tanstack'))?.projects?.['one']).toHaveLength(MAX_CONFIRMED_HASHES);
  });

  it('names the project option in the add command of a package pack that is no known pack', async () => {
    project(one.root, 'First.');
    await confirmPackagePack((await resolvePackagePack('npm:@tanstack/react-thing'))!, one, yes);
    expect((await listAvailablePacks()).packs.find((pack) => pack.id === 'npm-tanstack-react-thing')?.addCommand)
      .toBe('pan skills pack add npm:@tanstack/react-thing --project <key>');
  });

  it('says why a project without a match cannot add the pack', async () => {
    write(join(one.root, 'package.json'), JSON.stringify({ dependencies: { '@tanstack/bare': '*', '@tanstack/gone': '*' } }));
    write(join(one.root, 'node_modules/@tanstack/bare/package.json'), '{"name":"@tanstack/bare"}');
    await expect(confirmPackagePack(TANSTACK, one, yes)).rejects.toMatchObject({
      code: 'no-packages',
      message: 'one names no @tanstack package that ships skills; without skills: @tanstack/bare; named but not installed: @tanstack/gone',
    });
  });

  it('keeps an npm package pack away from the git paths', async () => {
    project(one.root, 'First.');
    await expect(addPack({ id: 'tanstack', url: 'npm:@tanstack/*', ref: 'installed' }, yes)).rejects.toMatchObject({ code: 'bad-id' });
    await confirmPackagePack(TANSTACK, one, yes);
    expect(await packUpdateAvailable((await getPack('tanstack'))!)).toBeNull();
    await expect(updatePack('tanstack', {}, yes)).rejects.toMatchObject({ code: 'bad-id' });
    await expect(syncPack('tanstack')).rejects.toMatchObject({ code: 'bad-id' });
  });
});

describe('a launch with an npm package pack', () => {
  beforeEach(async () => {
    project(one.root, 'First.');
    await confirmPackagePack(TANSTACK, one, yes);
    await setSkillOverride({ level: 'global', pack: 'tanstack', enabled: true });
  });

  it('mounts the confirmed snapshot under the mounted name, also after a version bump with the same text', async () => {
    project(one.root, 'First.', '2.0.0');
    const link = join(home, 'link');
    expect(await applyClaudePacks({ cwd: one.root }, link)).toEqual({ warnings: [], packs: { tanstack: ['react-thing-state'] } });
    expect(await readFile(join(link, 'tanstack/skills/react-thing-state/SKILL.md'), 'utf8'))
      .toBe('---\nname: react-thing-state\ndescription: State\n---\nFirst.\n');
  });

  it('goes on without the pack, with a warning, when the text changed, is missing or belongs to another project', async () => {
    project(one.root, 'Changed by an agent.');
    expect(await launch(one.root)).toMatchObject({ selection: { packs: [] }, warnings: [warning('--project one')] });
    rmSync(join(one.root, 'node_modules'), { recursive: true });
    expect((await launch(one.root)).warnings).toEqual([warning('--project one')]);
    project(two.root, 'First.');
    expect(await launch(two.root)).toMatchObject({ selection: { packs: [] }, warnings: [warning('--project two')] });
  });

  it('mounts an older confirmed text where that one is installed', async () => {
    const older = (await getPack('tanstack'))!.commit;
    const workspace = join(one.root, 'workspaces/feature-one-7');
    project(workspace, 'First.');
    project(one.root, 'Newer.');
    const newer = (await confirmPackagePack(TANSTACK, one, yes)).preview.commit;
    expect((await launch(one.root)).selection.packs).toMatchObject([{ commit: newer }]);
    expect((await launch(workspace)).selection.packs).toMatchObject([{ commit: older, root: packExtractDir('tanstack', older) }]);
    project(workspace, 'Unseen.');
    expect((await launch(workspace)).warnings).toEqual([warning('--issue ONE-7')]);
  });

  it('is silent when the pack is off', async () => {
    await setSkillOverride({ level: 'global', pack: 'tanstack', enabled: false });
    project(one.root, 'Changed.');
    expect(await launch(one.root)).toMatchObject({ selection: { packs: [] }, warnings: [] });
    expect((await launch(two.root)).unloaded).toEqual([]);
  });

  it('rebuilds a missing snapshot only from the confirmed text', async () => {
    const { commit } = (await getPack('tanstack'))!;
    const rootOf = async () => one.root;
    rmSync(packExtractDir('tanstack', commit), { recursive: true });
    expect((await launch(one.root)).warnings).toEqual(['[launcher] WARNING: skill pack tanstack not cached; run pan skills pack sync tanstack']);
    expect(await syncPackagePack('tanstack', rootOf)).toEqual({ commit, missing: [] });
    expect((await launch(one.root)).selection.packs).toHaveLength(1);
    rmSync(packExtractDir('tanstack', commit), { recursive: true });
    project(one.root, 'Changed.');
    expect(await syncPackagePack('tanstack', rootOf)).toEqual({ commit, missing: ['one'] });
    expect(existsSync(packExtractDir('tanstack', commit))).toBe(false);
  });
});

describe('listPackCatalog and packageRootFor', () => {
  it('shows each project its own confirmed text', async () => {
    project(one.root, 'First.');
    project(two.root, 'Second.');
    const a = (await confirmPackagePack(TANSTACK, one, yes)).preview.commit;
    const b = (await confirmPackagePack(TANSTACK, two, yes)).preview.commit;
    expect(await listPackCatalog({ projectKey: 'one' })).toMatchObject([{ commit: a, confirmed: [a] }]);
    expect(await listPackCatalog()).toMatchObject([{ commit: b, confirmed: [], cached: true }]);
  });

  it('reads a polyrepo workspace as a whole and stops at the nearest checkout', async () => {
    const workspace = join(roots, 'poly/workspaces/feature-one-9');
    mkdirSync(join(workspace, 'docs/deep'), { recursive: true });
    expect(await packageRootFor(join(workspace, 'docs/deep'), join(roots, 'poly'))).toBe(workspace);
    expect(await packageRootFor(join(one.root), null)).toBe(one.root);
  });
});

describe('skills asked for one conversation', () => {
  /** `root` names and installs one package with one skill called basics. */
  function onePackage(root: string, name: string): void {
    write(join(root, 'package.json'), JSON.stringify({ dependencies: { [name]: '*' } }));
    write(join(root, 'node_modules', name, 'package.json'), JSON.stringify({ name, version: '1.0.0', license: 'MIT' }));
    write(join(root, 'node_modules', name, 'skills/basics/SKILL.md'), `---\nname: basics\ndescription: Basics\n---\n${name}\n`);
  }
  /** What `pan skills add` stores for a stopped conversation in `cwd`, or the error it answers. */
  async function add(cwd: string, request: { skills?: string[]; packs?: string[] }): Promise<unknown> {
    const stored = vi.fn();
    const row = { name: 'conv-a', tmuxSession: 'conv-a', cwd, harness: 'claude-code', skillOverrides: null } as unknown as LegacyConversation;
    const { status, body } = await applyConversationSkills('conv-a', { skills: [], packs: [], off: [], restart: false, refresh: false, ...request }, { self: false }, {
      getConversationByName: () => row,
      setConversationSkillOverrides: stored,
      isShutdownDraining: () => false,
      isAlive: async () => ({ alive: false, reason: 'no-session' }),
    });
    return status === 200 ? stored.mock.calls[0]?.[1] : body;
  }

  it('takes the skills the project of the conversation confirmed, not the newest of any project', async () => {
    onePackage(one.root, '@tanstack/react-router');
    onePackage(two.root, '@tanstack/react-table');
    await confirmPackagePack(TANSTACK, one, yes);
    await confirmPackagePack(TANSTACK, two, yes);
    const router = { 'tanstack/react-router-basics': true };
    const table = { 'tanstack/react-table-basics': true };

    expect(await resolveConversationSkillFlags({ skills: [], packs: ['tanstack'] }, { cwd: one.root })).toEqual(router);
    expect(await resolveConversationSkillFlags({ skills: ['tanstack/react-router-basics'], packs: [] }, { cwd: one.root })).toEqual(router);
    expect(await resolveConversationSkillFlags({ skills: [], packs: ['tanstack'] }, { cwd: two.root })).toEqual(table);
    expect(await add(one.root, { packs: ['tanstack'] })).toEqual(router);
    expect(await add(one.root, { skills: ['tanstack/react-router-basics'] })).toEqual(router);
    expect(await add(two.root, { packs: ['tanstack'] })).toEqual(table);

    const { selection, warnings } = await resolveLaunchPackSelection({ cwd: one.root, conversationLayer: router });
    expect(selection.packs.map(pack => [pack.id, pack.skills.map(skill => skill.name)])).toEqual([['tanstack', ['react-router-basics']]]);
    expect(warnings).toEqual([]);
  });

  it('refuses a pack the project has not confirmed instead of taking the skills of another project', async () => {
    onePackage(two.root, '@tanstack/react-table');
    await confirmPackagePack(TANSTACK, two, yes);
    const refusal = 'pack tanstack has no confirmed skills for this project; a person confirms them with pan skills pack add tanstack --project <key>';
    await expect(resolveConversationSkillFlags({ skills: [], packs: ['tanstack'] }, { cwd: one.root })).rejects.toThrow(refusal);
    expect(await add(one.root, { packs: ['tanstack'] })).toEqual({ error: refusal });
    expect(await add(roots, { skills: ['tanstack/react-table-basics'] })).toEqual({ error: refusal });
  });
});

describe('what the dashboard shows and confirms', () => {
  const states = async (of: typeof one) =>
    (await listProjectPackages(of)).packages.map(({ name, packId, added, state }) => ({ name, packId, added, state }));
  const row = { name: '@tanstack/react-thing', packId: 'tanstack' };

  it('says per project whether the installed text is confirmed, and turns changed text back into confirmed', async () => {
    project(one.root, 'First.');
    project(two.root, 'First.');
    expect(await states(one)).toEqual([{ ...row, added: false, state: 'new' }]);

    const shown = await previewPackagePack(TANSTACK, one);
    expect(await getPack('tanstack')).toBeNull();
    await addPackagePack(TANSTACK, one, shown.commit);
    expect(await states(one)).toEqual([{ ...row, added: true, state: 'confirmed' }]);
    expect(await states(two)).toEqual([{ ...row, added: true, state: 'new' }]);
    await expect(previewPackagePack(TANSTACK, one)).rejects.toMatchObject({ code: 'exists' });

    project(one.root, 'Second.', '1.1.0');
    expect(await states(one)).toEqual([{ ...row, added: true, state: 'changed' }]);
    const again = await previewPackagePack(TANSTACK, one);
    expect(again.diff).toMatchObject({ changed: ['react-thing-state'], added: [], removed: [] });
    await addPackagePack(TANSTACK, one, again.commit);
    expect(await states(one)).toEqual([{ ...row, added: true, state: 'confirmed' }]);
  });

  it('confirms nothing when the text changed after the preview', async () => {
    project(one.root, 'First.');
    const { commit } = await previewPackagePack(TANSTACK, one);
    project(one.root, 'Second.');
    await expect(addPackagePack(TANSTACK, one, commit)).rejects.toMatchObject({ code: 'commit-changed' });
    expect(await getPack('tanstack')).toBeNull();
  });

  it('names a package no pack covers as npm:<name>, and by its pack once that is added', async () => {
    write(join(one.root, 'package.json'), '{"dependencies":{"some-kit":"*"}}');
    write(join(one.root, 'node_modules/some-kit/package.json'), '{"name":"some-kit","version":"1.0.0"}');
    write(join(one.root, 'node_modules/some-kit/skills/use/SKILL.md'), '---\nname: use\ndescription: Use\n---\nText\n');
    expect(await states(one)).toEqual([{ name: 'some-kit', packId: 'npm:some-kit', added: false, state: 'new' }]);
    const ref = (await resolvePackagePack('npm:some-kit'))!;
    await addPackagePack(ref, one, (await previewPackagePack(ref, one)).commit);
    expect(await states(one)).toEqual([{ name: 'some-kit', packId: 'npm-some-kit', added: true, state: 'confirmed' }]);
  });
});
