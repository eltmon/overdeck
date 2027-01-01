/** PAN-8209 WI-3: the ownership table as the server gives it to each reader, and the text that every harness gets. On a real overdeck.db. */
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DelegationTarget } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const registry = vi.hoisted(() => ({ projects: {} as Record<string, { name: string; path: string }> }));
vi.mock('../../projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../projects.js')>()),
  getProjectSync: (key: string) => registry.projects[key] ?? null,
  listProjectsSync: () => Object.entries(registry.projects).map(([key, config]) => ({ key, config })),
  findProjectByPath: (path: string) => Object.values(registry.projects).find((project) => path.startsWith(project.path)) ?? null,
}));

import { type OverdeckTestDb, setupOverdeckTestDb, teardownOverdeckTestDb } from '../../../../tests/helpers/overdeck-test-db.js';
import { policyView } from '../../../dashboard/server/routes/agent-directory.js';
import type { DashboardCredential } from '../../../dashboard/server/routes/dashboard-auth.js';
import type { TargetDirectory } from '../../../dashboard/server/services/agent-directory-targets.js';
import { fleetPolicyFile, fleetPolicyTableFile } from '../../context-layers/layers.js';
import { renderManagedLaunchContext } from '../../context-layers/materialize.js';
import type { PolicyTarget } from '../policy-compile.js';
import { scopeOfProject } from '../policy-load.js';
import { readPolicyTable, writePolicyTables } from '../policy-table.js';

const target = (id: string, name: string, tags: string[], kind: 'role' | 'a2a'): PolicyTarget => ({ id, kind, name, hostLabel: 'host', tags, takesWork: true });
const POLICY = `version: 1
routes:
  review: { requires: [code-review], prefer: [a2a/gw.example/reviewer] }
  build: { requires: [code] }
house_rules: { billing: Do not change the billing service. }
`;

let db: OverdeckTestDb;
let shop: string;
let targets: PolicyTarget[];
const everything = async () => targets;
const write = (root: string | null, text: string) => {
  mkdirSync(dirname(fleetPolicyFile(root)), { recursive: true });
  writeFileSync(fleetPolicyFile(root), text);
};
const text = (key: string | null = null) => readFileSync(fleetPolicyTableFile(key), 'utf8');

beforeEach(() => {
  db = setupOverdeckTestDb();
  shop = join(db.home, 'shop');
  registry.projects = { shop: { name: 'Shop', path: shop } };
  targets = [target('env/role:worker', 'worker', ['code', 'code-review'], 'role'), target('a2a/gw.example/reviewer', 'gw.example/reviewer', ['code-review'], 'a2a')];
});
afterEach(() => teardownOverdeckTestDb(db));

describe('the text of pan sync', () => {
  it('is the same after a second sync, follows the tags, and goes with the file', async () => {
    write(null, POLICY);
    await writePolicyTables(everything);
    const [first, written] = [text(), statSync(fleetPolicyTableFile(null)).mtimeMs];
    expect(first).toContain('| build | code | `worker` | none |');
    await writePolicyTables(everything);
    expect([text(), statSync(fleetPolicyTableFile(null)).mtimeMs]).toEqual([first, written]);
    targets = [...targets, target('env/role:tester', 'tester', ['code'], 'role')];
    await writePolicyTables(everything);
    expect(text()).toContain('| build | code | `tester` | `worker` |');
    rmSync(fleetPolicyFile(null));
    await writePolicyTables(everything);
    expect(existsSync(fleetPolicyTableFile(null))).toBe(false);
  });

  it('names no external agent, because every session can read it', async () => {
    write(null, POLICY);
    await writePolicyTables(everything);
    expect(text()).toContain('| review | code-review | an agent that `list_agents` shows to those who may use it | `worker` |');
    expect(text()).not.toContain('gw.example');
  });

  it('reaches every harness once, the one of the project before the one of the operator, and nobody without a file', async () => {
    const of = (workspace: string, harness: 'claude-code' | 'codex' | 'pi') => renderManagedLaunchContext(workspace, harness);
    expect(of(shop, 'codex')).not.toContain('## Fleet policy');
    write(null, POLICY);
    write(shop, 'version: 1\nroutes: { paint: { requires: [code] } }');
    await writePolicyTables(everything);
    for (const harness of ['claude-code', 'codex', 'pi'] as const) {
      expect(of(shop, harness).split('## Fleet policy')).toHaveLength(2);
      expect(of(shop, harness)).toContain(text('shop').trim());
      expect(of(join(db.home, 'elsewhere'), harness)).toContain(text().trim());
      expect(of(join(db.home, 'elsewhere'), harness)).not.toContain('paint');
    }
  });

  it('keeps the last valid table while the file is wrong, and says that nothing starts', async () => {
    write(null, POLICY);
    await writePolicyTables(everything);
    const version = /version (\d+)/.exec(text())![1];
    write(null, POLICY.replace('version: 1', 'version: 9'));
    await writePolicyTables(everything);
    expect(text()).toContain(`no delegation starts until the operator corrects it. This is version ${version}, the last valid one.`);
    expect(text()).toContain('| build (blocked by an error) |');
  });
});

describe('the table', () => {
  const table = async (scope = scopeOfProject('shop')) => (await readPolicyTable(scope, everything, () => true)).table;
  const row = (of: Awaited<ReturnType<typeof table>>, task: string) => of.rows.find((one) => one.task === task)!;

  it('says for each kind of work who never gets it, also by the route for every kind', async () => {
    write(null, POLICY.replace('routes:', 'routes:\n  "*": { forbid: [role:worker] }'));
    const review = row(await table(), 'review');
    expect(review).toMatchObject({ specialist: { id: 'a2a/gw.example/reviewer' }, fallback: [], forbidden: [{ id: 'env/role:worker' }] });
  });

  it('shows a blocked kind as it was in the last valid version, and the others as they are', async () => {
    write(null, POLICY);
    const { revision } = await table();
    write(null, POLICY.replace('requires: [code-review]', 'requires: [code-reveiw]').replace('requires: [code] }', 'requires: [code], tie_break: [code-review] }').replace('billing service', 'invoices'));
    const now = await table();
    expect(now).toMatchObject({ lastValid: { revision } });
    expect(now.revision).toBeGreaterThan(revision!);
    expect(row(now, 'review')).toMatchObject({ requires: ['code-review'], specialist: { id: 'a2a/gw.example/reviewer' }, blocked: true });
    expect(row(now, 'build').blocked).toBe(false);
    expect(now.rules.find(({ id }) => id === 'billing')?.text).toContain('invoices');
  });

  it('compares with no version when a tag went and the files stayed', async () => {
    write(null, POLICY);
    await table();
    targets = targets.map((one) => ({ ...one, tags: ['code'] }));
    expect(await table()).toMatchObject({ lastValid: null, errorCount: 2 });
  });

  it('goes back to the version of the operator when the project has no file any more', async () => {
    write(null, POLICY);
    write(shop, 'version: 1\nhouse_rules: { old: From the old project file. }');
    await table();
    rmSync(fleetPolicyFile(shop));
    write(null, POLICY.replace('billing service', 'invoices'));
    const { revision } = await table();
    write(null, 'version: 9');
    const now = await table();
    expect(now).toMatchObject({ revision: null, lastValid: { revision } });
    expect(now.rules.map(({ id }) => id)).not.toContain('old');
  });
});

describe('GET /api/agent-directory/policy', () => {
  /** The operator sees all and edits; an agent of another kind sees the roles. */
  const directory = {
    policyTargets: everything,
    list: async (credential: DashboardCredential | null) => targets.filter(({ kind }) => credential?.kind === 'root-session' || kind === 'role') as unknown as DelegationTarget[],
    editor: async (credential: DashboardCredential | null) => (credential?.kind === 'root-session' ? { id: 'operator', label: 'Ed', administers: true } : null),
  } as unknown as TargetDirectory;
  const operator = { kind: 'root-session' } as DashboardCredential;
  const agent = { kind: 'token', tokenId: 't', scopes: ['read:state'] } as unknown as DashboardCredential;

  it('gives the operator the names, the places and the projects', async () => {
    write(null, POLICY.replace('[code]', '[holograms]'));
    const view = await policyView(directory, operator, scopeOfProject('shop'));
    expect(view).toMatchObject({ projectKey: 'shop', projects: [{ key: 'shop', name: 'Shop' }], errorCount: 1, files: { operator: fleetPolicyFile(null), project: fleetPolicyFile(shop) } });
    expect(view.problems).toContainEqual(expect.objectContaining({ code: 'unknown-tag', file: fleetPolicyFile(null), line: 4 }));
    expect(view.rows.find(({ task }) => task === 'review')).toMatchObject({ specialist: { id: 'a2a/gw.example/reviewer' }, blocked: false });
    expect(view.rows.find(({ task }) => task === 'build')).toMatchObject({ specialist: null, blocked: true });
  });

  it('gives another reader restricted entries, and how many errors there are', async () => {
    write(null, POLICY.replace('[code]', '[holograms]'));
    write(shop, 'version: 1\nhouse_rules: { secret-plan: Say nothing about the merger. }');
    // It asks for the project, and gets the policy of the operator.
    const view = await policyView(directory, agent, scopeOfProject('shop'));
    expect(view.projectKey).toBeNull();
    expect(JSON.stringify(view)).not.toContain('merger');
    expect(view).toMatchObject({ projects: [], problems: null, files: null, errorCount: 1 });
    expect(view.rows.find(({ task }) => task === 'review')).toMatchObject({ specialist: { id: null, name: null, hostLabel: null }, fallback: [{ name: 'worker' }] });
    expect(JSON.stringify(view)).not.toMatch(/gw\.example|fleet\.yaml|holograms"\./);
  });
});
