/** PAN-8209 WI-1: what a fleet policy says, what is wrong with it and where, and which version of it counts. On a real overdeck.db. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The place of the real projects.yaml is fixed when the module loads, before a test has its own home.
const registry = vi.hoisted(() => ({ projects: {} as Record<string, { name: string; path: string }> }));
vi.mock('../../projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../projects.js')>()),
  getProjectSync: (key: string) => registry.projects[key] ?? null,
  listProjectsSync: () => Object.entries(registry.projects).map(([key, config]) => ({ key, config })),
}));

import { type OverdeckTestDb, setupOverdeckTestDb, teardownOverdeckTestDb } from '../../../../tests/helpers/overdeck-test-db.js';
import { fleetPolicyStep } from '../../../cli/commands/fleet-policy-step.js';
import { fleetPolicyFile } from '../../context-layers/layers.js';
import { blockersOf, compilePolicy, placeOf, type PolicyTarget, STANDARD_RULES } from '../policy-compile.js';
import { lastValidPolicy, loadPolicy, OPERATOR_SCOPE, scopeOfProject } from '../policy-load.js';

const target = (id: string, tags: string[], fields: Partial<PolicyTarget> = {}): PolicyTarget => ({ id, kind: 'a2a', name: id.split('/').at(-1)!, hostLabel: 'host', tags, takesWork: true, ...fields });
const WORKER = target('here/role:worker', ['code', 'fast'], { kind: 'role', name: 'role:worker' });
const QA = target('a2a/qa.example/phone', ['mobile-qa', 'screenshots']);
const LAB = target('a2a/lab.example/phone', ['mobile-qa', 'fast']);
const DIRECTORY = [WORKER, QA, LAB, target('here/mb_1', ['legal'], { kind: 'bot', name: 'Lex', takesWork: false })];

const compile = (operator: string | null, project: string | null = null, directory: readonly PolicyTarget[] | null = DIRECTORY) =>
  compilePolicy({ operator: operator === null ? null : { file: '/o/fleet.yaml', text: operator }, project: project === null ? null : { file: '/p/fleet.yaml', text: project } }, directory);
const errors = (...args: Parameters<typeof compile>) => compile(...args).problems.filter(({ severity }) => severity === 'error');
const found = (...args: Parameters<typeof compile>) => errors(...args).map((problem) => [problem.code, placeOf(problem), problem.task]);
const routes = (...lines: string[]) => ['version: 1', 'routes:', ...lines.map((line) => `  ${line}`)].join('\n');

const OPERATOR = routes('qa:', '  requires: [mobile-qa]', '  prefer: [a2a/qa.example/phone, a2a/lab.example/phone]', '  forbid: [role:worker]') + '\nhouse_rules:\n  billing: Do not change the billing service.\n';

describe('compile.ac1: a problem says what and where', () => {
  it('names an unknown tag and an unknown agent with their place', () => {
    const problems = errors(routes('qa:', '  requires: [mobile-qa, holograms]', '  prefer: [a2a/qa.example/phone, a2a/gone.example/x]', '  tie_break: [quick]', '  forbid: [role:painter]'));
    expect(problems.map(({ code, message }) => [code, message])).toEqual([
      ['unknown-tag', 'No agent has the tag "holograms".'],
      ['unknown-tag', 'No agent has the tag "quick".'],
      ['unknown-agent', 'There is no agent with the id "a2a/gone.example/x".'],
      ['unknown-agent', 'There is no agent with the id "role:painter".'],
      ['contradiction', '"a2a/qa.example/phone" is preferred for qa and lacks holograms, which this work requires.'],
    ]);
    expect(problems.slice(0, 3).map(placeOf)).toEqual(['/o/fleet.yaml:4:27', '/o/fleet.yaml:6:17', '/o/fleet.yaml:5:36']);
  });

  it('warns about an agent that no route leads to, and stops nothing', () => {
    const { problems } = compile(OPERATOR);
    expect(problems).toEqual([{ severity: 'warning', code: 'uncovered-agent', message: 'No route leads to role:worker (here/role:worker).', file: null, line: null, column: null, task: null }]);
    expect(blockersOf(problems, 'qa')).toEqual([]);
    expect(compile('version: 1\nhouse_rules: { a: b }').problems).toEqual([]);
  });

  it.each<[string, string, unknown[]]>([
    ['two places for one agent', routes('qa:', '  requires: [mobile-qa]', '  prefer: [a2a/qa.example/phone, a2a/qa.example/phone]'), ['duplicate-priority', '/o/fleet.yaml:5:36', 'qa']],
    ['two places for one agent in two spellings', routes('code:', '  requires: [code]', '  prefer: [role:worker, here/role:worker]'), ['duplicate-priority', '/o/fleet.yaml:5:27', 'code']],
    ['two places for one tie-breaker', routes('qa:', '  requires: [mobile-qa]', '  tie_break: [fast, Fast]'), ['duplicate-priority', '/o/fleet.yaml:5:23', 'qa']],
    ['two routes in two spellings', routes('mobile qa: { requires: [mobile-qa] }', 'Mobile-QA: { requires: [fast] }'), ['ambiguous-rule', '/o/fleet.yaml:4:3', 'mobile-qa']],
    ['the same route twice', routes('qa: { requires: [mobile-qa] }', 'qa: { requires: [fast] }'), ['ambiguous-rule', '/o/fleet.yaml:4:3', null]],
    ['a capability for every kind of work', routes('"*": { requires: [fast] }'), ['ambiguous-rule', '/o/fleet.yaml:3:21', null]],
    ['preferred and forbidden', routes('qa:', '  requires: [mobile-qa]', '  prefer: [a2a/qa.example/phone]', '  forbid: [a2a/qa.example/phone]'), ['contradiction', '/o/fleet.yaml:5:14', 'qa']],
    ['preferred and forbidden for all', routes('qa: { requires: [mobile-qa], prefer: [a2a/qa.example/phone] }', '"*": { forbid: [a2a/qa.example/phone] }'), ['contradiction', '/o/fleet.yaml:3:41', 'qa']],
    ['no capability', routes('qa: { prefer: [a2a/qa.example/phone] }'), ['invalid-value', '/o/fleet.yaml:3:3', 'qa']],
    ['a typing mistake', routes('qa: { requires: [mobile-qa], forbids: [role:worker] }'), ['unknown-field', '/o/fleet.yaml:3:32', 'qa']],
    ['a write at a vendor', routes('qa: { requires: ["write:jira"] }'), ['invalid-value', '/o/fleet.yaml:3:20', 'qa']],
    ['no version', 'house_rules: { a: b }', ['invalid-value', '/o/fleet.yaml:1:1', null]],
    ['another format', 'version: 2', ['invalid-value', '/o/fleet.yaml:1:1', null]],
    ['nothing in the file', '', ['invalid-value', '/o/fleet.yaml:1:1', null]],
    ['no YAML', 'version: 1\nroutes: [', ['syntax', '/o/fleet.yaml:2:10', null]],
    ['a rule without a text', 'version: 1\nhouse_rules: { a: "  " }', ['invalid-value', '/o/fleet.yaml:2:16', null]],
  ])('refuses %s', (_what, text, problem) => {
    expect(found(text)).toContainEqual(problem);
  });

  it('never repeats a credential', () => {
    const key = ['sk', 'ant', 'api03', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0'].join('-');
    const { problems, rules } = compile(`version: 1\nroutes: { qa: { requires: ["${key}"], prefer: ["${key}"] } }\nhouse_rules: { login: "Use ${key}" }`);
    expect(problems.map(({ code }) => code)).toEqual(expect.arrayContaining(['credential']));
    expect(JSON.stringify([problems, rules])).not.toContain('A1b2C3d4');
  });

  it('takes no credential as the name of a route or a house rule', () => {
    const key = ['sk', 'ant', 'api03', 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6'].join('-');
    const compiled = compile(`version: 1\nroutes: { ${key}: { requires: [code] } }\nhouse_rules: { ${key}: Be kind. }`);
    expect(compiled.problems.filter(({ severity }) => severity === 'error').map(({ code, line }) => [code, line])).toEqual([['credential', 2], ['credential', 3]]);
    expect(JSON.stringify(compiled)).not.toContain('a1b2c3d4');
  });

  it('checks no names without a directory, and all the rest', () => {
    expect(found(routes('qa: { requires: [holograms], prefer: [a2a/gone/x] }'), null, null)).toEqual([]);
    expect(found(routes('qa: { requires: [holograms], prefer: [a2a/gone/x], forbid: [a2a/gone/x] }'), null, null)).toEqual([['contradiction', '/o/fleet.yaml:3:41', 'qa']]);
  });

  it('a wrong route concerns its kind of work only', () => {
    const { problems } = compile(routes('qa: { requires: [holograms] }', 'code: { requires: [code] }'));
    expect(blockersOf(problems, 'qa')).toHaveLength(1);
    expect([blockersOf(problems, 'code'), blockersOf(problems, null), blockersOf(problems, undefined)]).toEqual([[], [], []]);
    expect(blockersOf(compile(routes('"*": { forbid: [a2a/gone/x] }')).problems, undefined)).toHaveLength(1);
  });
});

describe('compile.ac2: a project adds to the policy of the operator and takes nothing away', () => {
  it('keeps what the operator requires, forbids and says', () => {
    const project = routes('qa: { requires: [fast], prefer: [a2a/lab.example/phone], forbid: [a2a/qa.example/phone] }') + '\nhouse_rules:\n  words: { text: Write short sentences., external: true }\n';
    const { routes: merged, rules, problems } = compile(OPERATOR, project);
    expect(problems.filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(merged).toEqual([{ task: 'qa', requires: ['fast', 'mobile-qa'], prefer: ['a2a/lab.example/phone'], tieBreak: [], forbid: ['a2a/qa.example/phone', 'role:worker'] }]);
    expect(rules).toEqual([
      ...STANDARD_RULES,
      { id: 'billing', text: 'Do not change the billing service.', origin: 'operator', external: false },
      { id: 'words', text: 'Write short sentences.', origin: 'project', external: true },
    ]);
  });

  it('takes the preferences of the operator where the project has none', () => {
    expect(compile(OPERATOR, routes('qa: { requires: [mobile-qa] }')).routes[0]!.prefer).toEqual(['a2a/qa.example/phone', 'a2a/lab.example/phone']);
  });

  it('refuses a project that wants less', () => {
    const project = routes('qa: { prefer: [here/role:worker] }') + '\nhouse_rules:\n  billing: Change what you like.\n  read-only: Write everywhere.\n';
    expect(found(OPERATOR, project)).toEqual(expect.arrayContaining([
      ['weakens-operator', '/p/fleet.yaml:3:18', 'qa'], ['weakens-operator', '/p/fleet.yaml:5:3', null], ['weakens-operator', '/p/fleet.yaml:6:3', null],
    ]));
    expect(compile(OPERATOR, project).rules.find(({ id }) => id === 'billing')?.text).toBe('Do not change the billing service.');
  });
});

describe('compile.ac2: which version counts', () => {
  let db: OverdeckTestDb;
  let project: string;
  const write = (root: string | null, text: string) => {
    mkdirSync(dirname(fleetPolicyFile(root)), { recursive: true });
    writeFileSync(fleetPolicyFile(root), text);
  };
  const load = (scope = OPERATOR_SCOPE, directory: readonly PolicyTarget[] = DIRECTORY) => loadPolicy(scope, async () => directory);

  beforeEach(() => {
    db = setupOverdeckTestDb();
    project = join(db.home, 'shop');
    registry.projects = { shop: { name: 'Shop', path: project }, other: { name: 'Other', path: join(db.home, 'other') } };
  });
  afterEach(() => teardownOverdeckTestDb(db));

  it('has version 0 and the standard rules without a file, and does not ask the directory', async () => {
    const loaded = await loadPolicy(scopeOfProject('shop'), async () => { throw new Error('nobody asks'); });
    expect(loaded).toMatchObject({ revision: 0, routes: [], rules: STANDARD_RULES, problems: [] });
    expect(lastValidPolicy(OPERATOR_SCOPE)).toBeNull();
  });

  it('counts up with a change and not without one', async () => {
    write(null, OPERATOR);
    const first = (await load()).revision!;
    expect((await load()).revision).toBe(first);
    write(null, `# only a comment\n${OPERATOR}`);
    expect((await load()).revision).toBe(first);
    write(null, OPERATOR.replace('billing service', 'invoices'));
    expect((await load()).revision).toBeGreaterThan(first);
  });

  it('a wrong version has no number, its jobs are blocked, and the last valid one can still be read', async () => {
    write(null, OPERATOR);
    const { revision } = await load();
    write(null, OPERATOR.replace('version: 1', 'version: one'));
    const broken = await load();
    expect(broken.revision).toBeNull();
    expect(blockersOf(broken.problems, undefined)).toHaveLength(1);
    expect(lastValidPolicy(OPERATOR_SCOPE)).toMatchObject({ revision, policy: { routes: [{ task: 'qa' }] } });
  });

  it('a tag that is gone makes the same version invalid for the next job', async () => {
    write(null, OPERATOR);
    const { revision } = await load();
    const without = await load(OPERATOR_SCOPE, DIRECTORY.filter(({ id }) => id !== QA.id));
    expect(without.revision).toBe(revision);
    expect(blockersOf(without.problems, 'qa').map(({ code }) => code)).toEqual(['unknown-agent']);
  });

  it('a change of one project moves no other', async () => {
    write(null, OPERATOR);
    const other = await load(scopeOfProject('other'));
    write(project, 'version: 1\nhouse_rules: { a: One. }');
    const shop = await load(scopeOfProject('shop'));
    expect(shop.rules.map(({ id }) => id)).toEqual(expect.arrayContaining(['billing', 'a']));
    write(project, 'version: 1\nhouse_rules: { a: Two. }');
    expect((await load(scopeOfProject('shop'))).revision).toBeGreaterThan(shop.revision!);
    expect((await load(scopeOfProject('other'))).revision).toBe(other.revision);
  });

  it('pan sync and pan context validate say what is wrong, each problem once', async () => {
    const lines: string[] = [];
    expect(await fleetPolicyStep((line) => lines.push(line), { write: false, directory: async () => DIRECTORY })).toEqual({ errors: 0, warnings: 0, done: true });
    expect(lines).toEqual([]);
    write(null, OPERATOR.replace('[mobile-qa]', '[holograms]'));
    write(project, 'version: 1');
    expect(await fleetPolicyStep((line) => lines.push(line), { write: false, directory: async () => DIRECTORY })).toMatchObject({ errors: 3, done: true });
    expect(lines.filter((line) => line.includes('No agent has the tag "holograms"'))).toHaveLength(1);
    expect(lines.join('\n')).toContain(`${fleetPolicyFile(null)}:4:16`);
    // `pan sync` must come back to a table that it could not write.
    expect(await fleetPolicyStep((line) => lines.push(line), { write: true, directory: async () => { throw new Error('locked'); } })).toMatchObject({ done: false });
  });
});
