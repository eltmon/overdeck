/** PAN-8214 WI-1: what a playbook says, what is wrong with it and where, and which version of it counts. On a real overdeck.db. */
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { PlaybookOrigin } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The place of the real projects.yaml is fixed when the module loads, before a test has its own home.
const registry = vi.hoisted(() => ({ projects: {} as Record<string, { name: string; path: string }>, packs: [] as Array<{ id: string; url: string; ref: string; commit: string; adapter?: string }>, on: {} as Record<string, boolean>, onIn: {} as Record<string, Record<string, boolean>> }));
vi.mock('../../projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../projects.js')>()),
  getProjectSync: (key: string) => registry.projects[key] ?? null,
  listProjectsSync: () => Object.entries(registry.projects).map(([key, config]) => ({ key, config })),
}));
vi.mock('../../skill-packs/sources.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../skill-packs/sources.js')>()), listPacks: async () => registry.packs }));
vi.mock('../../skill-overrides/store.js', () => ({
  loadSkillOverrideLayers: async ({ projectKey }: { projectKey?: string }) => ({ global: {}, packs: { global: registry.on, ...(projectKey ? { project: registry.onIn[projectKey] ?? {} } : {}) } }),
}));

import { type OverdeckTestDb, setupOverdeckTestDb, teardownOverdeckTestDb } from '../../../../tests/helpers/overdeck-test-db.js';
import { fleetPlaybooksStep } from '../../../cli/commands/fleet-playbooks-step.js';
import { fleetPlaybooksDir, fleetPlaybooksTableFile, fleetPolicyFile } from '../../context-layers/layers.js';
import { renderManagedLaunchContext } from '../../context-layers/materialize.js';
import { packExtractDir } from '../../skill-packs/sources.js';
import { loadPlaybooks, type PlaybookLook, playbookRevision } from '../playbooks-load.js';
import { playbookDigest } from '../playbooks-parse.js';
import { checkDefinition, operatorTargets, type PlaybookWorld, validatePlaybooks, writesIn } from '../playbooks-validate.js';
import { compilePolicy, type PolicyTarget } from '../policy-compile.js';
import { OPERATOR_SCOPE, scopeOfProject } from '../policy-load.js';
import { agent, AGENTS, DESIGNER, FEATURE, PHONE, WORKER } from './playbooks-fixture.js';

const COMMIT = 'a'.repeat(40);
const from = (file: string, kind: PlaybookOrigin['kind'] = 'operator'): PlaybookOrigin =>
  ({ kind, file, projectKey: kind === 'project' ? 'app' : null, pack: kind === 'pack' ? { id: 'mobile', url: 'https://git.example/mobile', commit: COMMIT } : null });
const world = (agents: readonly PolicyTarget[] = AGENTS, policy: string | null = null): PlaybookWorld =>
  ({ targets: operatorTargets(agents), writes: writesIn(agents), policy: compilePolicy({ operator: policy === null ? null : { file: '/o/fleet.yaml', text: policy }, project: null }, agents) });
const validate = (text: string, look: PlaybookWorld | null = world()) => validatePlaybooks([{ origin: from('/p/one.yaml'), text }], look);
const errors = (...args: Parameters<typeof validate>) => validate(...args).problems.filter(({ severity }) => severity === 'error');
const codes = (...args: Parameters<typeof validate>) => errors(...args).map(({ code, step, line }) => [code, step, line]);
const edit = (...changes: Array<[string, string]>): string => changes.reduce((text, [before, after]) => {
  expect(text).toContain(before);
  return text.replace(before, after);
}, FEATURE);

describe('validate.ac1: one normal form, and a capability that nobody has', () => {
  it('reads the same playbook from a project and from a pack as one definition', () => {
    // The same content in another order, another style and with comments.
    const other = `# From the pack.
output: { evidence: [build.pull_request, check.verdict], title: "A tested screen" }
title: Build a screen for the   phone app
id: mobile-feature
steps:
  - { id: design, evidence: { screens: { type: link, optional: false } }, uses: [ticket], task: Design the screen., requires: [Design], approval: false }
  - id: build
    task: "Build the screen."
    evidence: { pull_request: link }
    uses: [design.screens, ticket]
    requires: [code]
${FEATURE.slice(FEATURE.indexOf('  - id: check'), FEATURE.indexOf('output:'))}inputs:
  secret_note: { optional: true, type: text }
  environment: { type: link }
  ticket: { about: The ticket with the request., type: link }
match: [Mobile-Feature]
version: 1
`;
    const project = validatePlaybooks([{ origin: from('/app/x.yaml', 'project'), text: FEATURE }], world());
    const pack = validatePlaybooks([{ origin: from('/packs/y.yaml', 'pack'), text: other }], world());
    expect([project.problems, pack.problems]).toEqual([[], []]);
    expect(pack.playbooks[0]!.definition).toEqual(project.playbooks[0]!.definition);
    expect(playbookDigest(pack.playbooks[0]!.definition)).toBe(playbookDigest(project.playbooks[0]!.definition));
    expect([project, pack].map(({ playbooks }) => [playbooks[0]!.valid, playbooks[0]!.origin.kind])).toEqual([[true, 'project'], [true, 'pack']]);
  });

  it('names the step and the capability that no agent has', () => {
    const { playbooks, problems } = validate(FEATURE, world([WORKER, DESIGNER]));
    expect(playbooks[0]!.valid).toBe(false);
    expect(problems).toEqual([{
      severity: 'error', code: 'unknown-capability', message: 'check requires mobile-qa, and no agent has it.', file: '/p/one.yaml', line: 23, column: 16, playbook: 'mobile-feature', step: 'check', tag: 'mobile-qa',
    }]);
    // The version that a run keeps is checked in the same way.
    expect(checkDefinition(playbooks[0]!.definition, world([WORKER, DESIGNER]))).toEqual([{ ...problems[0], file: null, line: null, column: null }]);
  });

  it('wants one agent with all of the tags, who takes the work', () => {
    const both = edit(['requires: [mobile-qa]', 'requires: [mobile-qa, design]']);
    expect(codes(both)).toEqual([['no-agent', 'check', 23]]);
    expect(codes(FEATURE, world([WORKER, DESIGNER, { ...PHONE, takesWork: false }]))).toEqual([['no-grant', 'check', 23]]);
    expect(codes(both, world([...AGENTS, agent('a2a/all', ['mobile-qa', 'design'])]))).toEqual([]);
  });
});

describe('validate.ac2: what is refused before anything is called', () => {
  it.each<[string, Array<[string, string]>, unknown[]]>([
    ['a capability from a result', [['requires: [mobile-qa]', 'requires: [design.screens]']], ['untrusted-grant', 'check', 23]],
    ['an agent from a result', [['requires: [mobile-qa]', 'requires: [mobile-qa]\n    prefer: build.pull_request']], ['untrusted-grant', 'check', 24]],
    ['a kind of work from a result', [['requires: [mobile-qa]', 'task_type: design.screens']], ['untrusted-grant', 'check', 23]],
    ['an approval from a result', [['requires: [mobile-qa]', 'requires: [mobile-qa]\n    approval: build.pull_request']], ['untrusted-grant', 'check', 24]],
    ['a right', [['requires: [mobile-qa]', 'requires: [mobile-qa]\n    permissions: [admin]']], ['grants-access', 'check', 24]],
    ['a right for all steps', [['match:', 'grants: { design: operate }\nmatch:']], ['grants-access', null, 4]],
    ['an expression in a task', [['task: Design the screen.', 'task: "Design {{ ticket }}"']], ['expression', 'design', 12]],
    ['an expression in a capability', [['requires: [design]', 'requires: ["${design.role}"]']], ['expression', 'design', 11]],
    ['a type that runs', [['task: Design the screen.', 'task: !!js/function "x"']], ['syntax', null, 12]],
    ['later evidence', [['uses: [ticket]', 'uses: [ticket, check.verdict]']], ['cycle', 'design', 13]],
    ['later evidence without a circle', [['uses: [ticket]', 'uses: [ticket, check.verdict]'], ['uses: [environment, design.screens, build.pull_request]', 'uses: [environment]']], ['future-reference', 'design', 13]],
    ['its own evidence', [['uses: [ticket]', 'uses: [design.screens]']], ['cycle', 'design', 13]],
    ['evidence that no step has', [['uses: [ticket]', 'uses: [ticket, design.colors]']], ['unknown-reference', 'design', 13]],
    ['an input that is not there', [['uses: [ticket]', 'uses: [tickets]']], ['unknown-reference', 'design', 13]],
    ['an output that no step has', [['check.verdict]', 'check.report]']], ['unknown-reference', null, 36]],
    ['two steps with one id', [['- id: build', '- id: design']], ['duplicate-id', null, 16]],
    ['a condition on something else', [['{ evidence: verdict, is: pass }', '{ evidence: screens, is: pass }']], ['unknown-reference', 'check', 31]],
    ['a condition that is never true', [['{ evidence: verdict, is: pass }', '{ evidence: verdict, is: passed }']], ['invalid-value', 'check', 31]],
    ['a limit for text', [['{ evidence: verdict, is: pass }', '{ evidence: verdict, at_least: 1 }']], ['invalid-value', 'check', 31]],
    ['a typing mistake', [['success:', 'sucess:']], ['unknown-field', 'check', 31]],
    ['a step without evidence', [['      screens: link', '      screens: { type: link, optional: true }']], ['invalid-value', 'design', 10]],
    ['no capability', [['    requires: [design]\n', '']], ['invalid-value', 'design', 10]],
    ['two vendors in a step', [['requires: [code]', 'requires: ["write:github", "write:slack"]']], ['invalid-value', 'build', 17]],
    ['a change at a vendor without the operator', [['requires: [code]', 'requires: ["write:github"]\n    approval: false']], ['policy-conflict', 'build', 18]],
  ])('refuses %s', (_what, changes, problem) => {
    expect(codes(edit(...changes))).toContainEqual(problem);
    expect(validate(edit(...changes)).playbooks.every(({ valid }) => !valid)).toBe(true);
  });

  it('refuses what the policy forbids, and a preference against it', () => {
    const policy = (route: string) => `version: 1\nroutes:\n  ${route}\n`;
    const asQa = edit(['requires: [mobile-qa]', 'task_type: qa\n    prefer: a2a/qa.example/phone']);
    expect(codes(asQa, world(AGENTS, policy('qa: { requires: [mobile-qa] }')))).toEqual([]);
    expect(codes(asQa)).toEqual([['invalid-value', 'check', 23]]);
    expect(codes(asQa, world(AGENTS, policy('qa: { requires: [mobile-qa], forbid: [a2a/qa.example/phone] }')))).toEqual([['policy-conflict', 'check', 23], ['policy-conflict', 'check', 24]]);
    expect(codes(FEATURE, world(AGENTS, policy('"*": { forbid: [role:worker] }')))).toEqual([['policy-conflict', 'build', 17]]);
    expect(codes(asQa, world(AGENTS, policy('qa: { requires: [holograms] }')))).toEqual([['policy-invalid', 'check', 23]]);
    expect(codes(edit(['requires: [mobile-qa]', 'requires: [mobile-qa]\n    prefer: role:worker']))).toEqual([['no-agent', 'check', 24]]);
    expect(codes(edit(['requires: [mobile-qa]', 'requires: [mobile-qa]\n    prefer: a2a/gone']))).toEqual([['unknown-agent', 'check', 24]]);
  });

  it('sends a change at a vendor to its owner only, and always asks the operator first', () => {
    const write = edit(['requires: [code]', 'requires: ["write:gh"]']);
    expect(codes(write)).toEqual([['unknown-capability', 'build', 17]]);
    const { playbooks } = validate(write, world([...AGENTS, agent('here/mb_1', ['write:github'], { kind: 'bot', takesWork: false })]));
    expect([playbooks[0]!.valid, playbooks[0]!.definition.steps.map(({ approval }) => approval)]).toEqual([true, [false, true, false]]);
  });

  it('refuses both of two playbooks with one id, and lets two share a kind of work', () => {
    const second = (text: string) => validatePlaybooks([{ origin: from('/a.yaml'), text: FEATURE }, { origin: from('/b.yaml', 'pack'), text }], world());
    const same = second(FEATURE);
    expect(same.problems.map(({ code, file, message }) => [code, file, message.includes(file === '/a.yaml' ? '/b.yaml' : '/a.yaml')])).toEqual([['duplicate-id', '/a.yaml', true], ['duplicate-id', '/b.yaml', true]]);
    expect(same.playbooks.map(({ valid }) => valid)).toEqual([false, false]);
    const shared = second(edit(['id: mobile-feature', 'id: quick-feature']));
    expect(shared.playbooks.map(({ valid }) => valid)).toEqual([true, true]);
    expect(shared.problems.map(({ severity, code }) => [severity, code])).toEqual([['warning', 'shared-match'], ['warning', 'shared-match']]);
  });

  it('never repeats a credential', () => {
    const key = ['sk', 'ant', 'api03', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0'].join('-');
    for (const text of [edit(['task: Design the screen.', `task: Use ${key}`]), edit(['requires: [design]', `requires: ["${key}"]`]), edit(['uses: [ticket]', `uses: ["${key}"]`]), edit(['  environment: link', `  ${key}: link`])]) {
      const result = validate(text);
      expect(result.problems.map(({ code }) => code)).toContain('credential');
      expect(JSON.stringify(result)).not.toContain('A1b2C3d4');
    }
  });

  it.each([['', 'invalid-value'], ['steps: [', 'syntax'], ['version: 1\nid: a\nid: b', 'syntax'], [null, 'unreadable'], [`# ${'x'.repeat(70_000)}`, 'invalid-value']])('refuses a file that is none: %s', (text, code) => {
    const { playbooks, problems } = validatePlaybooks([{ origin: from('/x.yaml'), text }], world());
    expect([playbooks, problems[0]!.code]).toEqual([[], code]);
  });
});

describe('the files, the packs and the versions', () => {
  let db: OverdeckTestDb;
  const look = (agents: readonly PolicyTarget[] = AGENTS): PlaybookLook => ({ everyone: async () => agents, visible: operatorTargets });
  const put = (file: string, text: string): void => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  const packFile = (name: string): string => join(packExtractDir('mobile', COMMIT), 'playbooks', name);

  beforeEach(() => {
    db = setupOverdeckTestDb();
    registry.projects = { app: { name: 'App', path: join(db.home, 'app') }, other: { name: 'Other', path: join(db.home, 'other') } };
    registry.packs = [{ id: 'mobile', url: 'https://git.example/mobile', ref: 'main', commit: COMMIT }];
    registry.on = {};
    registry.onIn = {};
  });
  afterEach(() => teardownOverdeckTestDb(db));

  it('asks nobody when there is no playbook', async () => {
    const everyone = vi.fn(async () => AGENTS);
    expect(await loadPlaybooks(OPERATOR_SCOPE, { everyone, visible: operatorTargets })).toMatchObject({ playbooks: [], problems: [] });
    expect(everyone).not.toHaveBeenCalled();
  });

  it('reads a pack only where it is on, with its commit as the origin', async () => {
    put(packFile('feature.yaml'), FEATURE);
    const ids = async (key: string | null) => (await loadPlaybooks(scopeOfProject(key), look())).playbooks.map(({ id, origin, version }) => [id, origin.pack?.commit, version?.revision]);
    expect(await ids('app')).toEqual([]);
    registry.onIn = { app: { mobile: true } };
    expect(await ids('app')).toEqual([['mobile-feature', COMMIT, 1]]);
    expect(await ids('other')).toEqual([]);
    registry.packs[0]!.adapter = 'npm-packages';
    expect(await ids('app')).toEqual([]);
  });

  it('follows no link out of a project or a pack', async () => {
    put(join(db.home, 'private.yaml'), FEATURE);
    mkdirSync(fleetPlaybooksDir(registry.projects.app!.path), { recursive: true });
    symlinkSync(join(db.home, 'private.yaml'), join(fleetPlaybooksDir(registry.projects.app!.path), 'x.yaml'));
    const { playbooks, problems } = await loadPlaybooks(scopeOfProject('app'), look());
    expect([playbooks, problems.map(({ code }) => code)]).toEqual([[], ['unreadable']]);
  });

  it('counts the versions of each playbook, keeps the old ones, and moves none for another project', async () => {
    const file = join(fleetPlaybooksDir(registry.projects.app!.path), 'feature.yaml');
    const load = async (key = 'app') => (await loadPlaybooks(scopeOfProject(key), look())).playbooks[0]!.version;
    put(file, FEATURE);
    const first = (await load())!;
    put(file, `# A comment is no change.\n${FEATURE}`);
    expect(await load()).toEqual(first);
    put(join(fleetPlaybooksDir(registry.projects.other!.path), 'feature.yaml'), FEATURE);
    expect((await load('other'))!.revision).toBe(1);
    put(file, edit(['Design the screen.', 'Design two screens.']));
    const second = (await load())!;
    expect([first.revision, second.revision, second.key === first.key]).toEqual([1, 2, false]);
    put(file, edit(['requires: [design]', 'requires: [holograms]']));
    expect(await load()).toBeNull();
    expect(playbookRevision(first.key)).toEqual(first);
    expect(playbookRevision(second.key)!.definition.steps[0]!.task).toBe('Design two screens.');
  });

  it('writes the list with pan sync, says every problem once, and takes the list away again', async () => {
    const operator = join(fleetPlaybooksDir(null), 'feature.yaml');
    put(operator, FEATURE);
    put(fleetPolicyFile(registry.projects.app!.path), 'version: 1\nroutes:\n  "*": { forbid: [role:worker] }\n');
    const log: string[] = [];
    const step = (write: boolean, agents = AGENTS) => fleetPlaybooksStep((line) => log.push(line), { write, directory: async () => agents });
    expect(await step(false)).toEqual({ errors: 1, warnings: 0, done: true });
    expect(existsSync(fleetPlaybooksTableFile(null))).toBe(false);
    expect(await step(true)).toEqual({ errors: 1, warnings: 0, done: true });
    expect(log.filter((line) => line.includes('policy forbids'))).toHaveLength(2);
    expect(readFileSync(fleetPlaybooksTableFile(null), 'utf8')).toContain('| `mobile-feature`: Build a screen for the phone app | mobile-feature | environment (link), secret_note (text, optional), ticket (link) | design, build, check | 1 | the operator |');
    // A managed session gets it.
    expect(renderManagedLaunchContext(join(db.home, 'elsewhere'), 'codex')).toContain('## Playbooks: jobs in several steps');
    expect(readFileSync(fleetPlaybooksTableFile('app'), 'utf8')).toContain('has an error, does not run');
    expect(existsSync(fleetPlaybooksTableFile('other'))).toBe(false);

    registry.on = { mobile: true };
    registry.onIn = { other: { mobile: false } };
    rmSync(operator);
    put(packFile('feature.yml'), FEATURE);
    await step(true);
    expect(readFileSync(fleetPlaybooksTableFile(null), 'utf8')).toContain(`skill pack mobile at ${COMMIT.slice(0, 12)}`);
    expect(readFileSync(fleetPlaybooksTableFile('other'), 'utf8')).toBe('');

    registry.on = {};
    registry.onIn = {};
    await step(true);
    expect(existsSync(fleetPlaybooksTableFile(null))).toBe(false);
  });

  it('does not count as done when the agents cannot be read', async () => {
    put(join(fleetPlaybooksDir(null), 'feature.yaml'), FEATURE);
    expect(await fleetPlaybooksStep(() => undefined, { write: true, directory: async () => { throw new Error('offline'); } })).toEqual({ errors: 1, warnings: 0, done: false });
  });
});
