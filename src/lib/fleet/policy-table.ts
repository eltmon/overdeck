/**
 * The ownership table of the fleet policy (PAN-8209): for each kind of work the capabilities, the preferred specialist and
 * who follows. The Agents page and the text that `pan sync` writes for every harness come from `policyTable`, so they say
 * the same.
 *
 * The table comes from the policy and the tags alone. Who can be reached and what a caller may use changes from minute to
 * minute, so the match at the start of a job (`match-resolve.ts`) is the authority, and the text says so.
 *
 * `policyTable` gets the ids that its reader may see. Another agent becomes a restricted entry: the reader learns that there
 * is one, and neither its name nor its address. The text goes to every session of a harness, also to one that may not see the
 * external agents, so `writePolicyTables` shows it the roles of this computer only.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { FleetPolicyAgent, FleetPolicyRow, FleetPolicyVendor, FleetPolicyView } from '@overdeck/contracts';

import { fleetPolicyFile, fleetPolicyTableFile } from '../context-layers/layers.js';
import { listProjectsSync } from '../projects.js';
import { matchPolicyOf } from './policy-apply.js';
import { EVERY_TASK, type PolicyTarget } from './policy-compile.js';
import { lastValidPolicy, type LoadedPolicy, loadPolicy, OPERATOR_SCOPE, type PolicyScope } from './policy-load.js';

const RESTRICTED: FleetPolicyAgent = { id: null, name: null, hostLabel: null };
const VENDOR = 'write:';
const byId = (a: { id: string }, b: { id: string }): number => (a.id < b.id ? -1 : 1);

export type PolicyTable = Pick<FleetPolicyView, 'revision' | 'lastValid' | 'rows' | 'rules' | 'vendors' | 'uncovered' | 'errorCount'>;

/** `targets` is the look at the directory that `loaded` was checked with. */
export function policyTable(loaded: LoadedPolicy, targets: readonly PolicyTarget[], sees: (target: PolicyTarget) => boolean, lastValid = lastValidPolicy): PolicyTable {
  const whole = loaded.revision !== null;
  const errors = loaded.problems.filter(({ severity }) => severity === 'error');
  const blocked = (task: string): boolean => !whole || errors.some((problem) => problem.task === null || problem.task === task);
  const newest = errors.length > 0 ? lastValid(loaded.history) : null;
  // The same version can turn invalid when a tag goes. Then there is nothing to compare it with.
  const last = newest?.revision === loaded.revision ? null : newest;
  // An error that stops everything shows the whole last valid version, one in a route only that route of it.
  const routes = !last ? loaded.routes : !whole ? last.policy.routes
    : loaded.routes.map((route) => (blocked(route.task) && last.policy.routes.find(({ task }) => task === route.task)) || route);
  const { rules } = !whole && last ? last.policy : loaded;
  const show = (target: PolicyTarget): FleetPolicyAgent => (sees(target) ? { id: target.id, name: target.name, hostLabel: target.hostLabel } : RESTRICTED);
  const { preferences } = matchPolicyOf(routes, 0, targets);

  const inRoutes = new Set<string>();
  const rows = routes.map(({ task, requires }): FleetPolicyRow => {
    const every = task === EVERY_TASK;
    const { ranks, tieBreak = [], forbid: closed = [] } = preferences.find(({ taskType }) => taskType === (every ? null : task))!;
    const rankOf = ({ id }: PolicyTarget): number => ranks.find(({ targetId }) => targetId === id)?.rank ?? ranks.length + 1;
    // The same order as in `resolveMatch`: the rank, then the earlier tie-breaking tag, then the id.
    const order = (a: PolicyTarget, b: PolicyTarget): number => rankOf(a) - rankOf(b)
      || (tieBreak.map((tag) => Number(b.tags.includes(tag)) - Number(a.tags.includes(tag))).find((difference) => difference !== 0) ?? byId(a, b));
    const owners = targets
      .filter((target) => target.takesWork && !closed.includes(target.id) && (every ? rankOf(target) <= ranks.length : requires.every((tag) => target.tags.includes(tag))))
      .sort(order);
    for (const { id } of owners) inRoutes.add(id);
    const [specialist, ...fallback] = owners.map(show);
    return {
      task, requires, specialist: specialist ?? null, fallback,
      forbidden: targets.filter(({ id }) => closed.includes(id)).sort(byId).map(show),
      blocked: blocked(task),
    };
  });

  const vendors = [...new Set(targets.flatMap(({ tags }) => tags.filter((tag) => tag.startsWith(VENDOR))))].sort()
    .map((tag): FleetPolicyVendor => ({ vendor: tag.slice(VENDOR.length), owners: targets.filter(({ tags }) => tags.includes(tag)).sort(byId).map(show) }));
  return {
    revision: loaded.revision,
    lastValid: last && { revision: last.revision, checkedAt: last.checkedAt },
    rows, rules, vendors,
    uncovered: rows.length === 0 ? [] : targets.filter(({ id, takesWork }) => takesWork && !inRoutes.has(id)).sort(byId).map(show),
    errorCount: errors.length,
  };
}

/** The files and the directory, looked at once. */
export async function readPolicyTable(scope: PolicyScope, directory: () => Promise<readonly PolicyTarget[]>, sees: (target: PolicyTarget) => boolean): Promise<{ loaded: LoadedPolicy; table: PolicyTable }> {
  const targets = await directory();
  const loaded = await loadPolicy(scope, async () => targets);
  return { loaded, table: policyTable(loaded, targets, sees) };
}

const TEXT_MAX = 6_000;
const cell = (text: string): string => text.replace(/\|/g, '\\|');
const agentText = ({ id, name }: FleetPolicyAgent): string => (id === null ? 'an agent that `list_agents` shows to those who may use it' : `\`${cell(id.startsWith('a2a/') ? id : name ?? id)}\``);
const several = (agents: readonly FleetPolicyAgent[]): string => [...new Set(agents.map(agentText))].join(', ');

/** What a coordinator reads. The same table gives the same text. */
export function policyMarkdown(table: PolicyTable): string {
  const { revision, rows, rules, vendors, uncovered, lastValid } = table;
  const state = revision === null
    ? `The policy has an error, so no delegation starts until the operator corrects it.${lastValid ? ` This is version ${lastValid.revision}, the last valid one.` : ''}`
    : `Policy version ${revision} when this text was written.${lastValid ? ` A kind of work that is blocked by an error is shown as in version ${lastValid.revision}, the last valid one, if it was there.` : ''}`;
  const lines = [
    '## Fleet policy: who gets which work',
    '',
    `${state} Give work with \`delegate_task\` and \`taskType\`. Overdeck then chooses with the policy and the tags of that moment, and it is right where this table says something else. \`match_capability\` with the same word shows the choice and starts nothing.`,
    '',
    ...(rows.length === 0 ? ['No kind of work has a route.'] : [
      '| Kind of work | Required tags | Preferred specialist | Fallback |',
      '| --- | --- | --- | --- |',
      ...rows.map((row) => `| ${row.task === EVERY_TASK ? 'every other kind' : cell(row.task)}${row.blocked ? ' (blocked by an error)' : ''} | ${row.requires.map(cell).join(', ') || 'none'} | ${row.specialist ? agentText(row.specialist) : 'nobody'} | ${several(row.fallback) || 'none'} |`),
    ]),
    '',
    ...vendors.map(({ vendor, owners }) => `- Only ${several(owners)} writes to ${vendor}.`),
    ...(uncovered.length > 0 ? [`- In no route: ${several(uncovered)}.`] : []),
    '- Overdeck adds the house rules to every task. Do not repeat them. They are:',
    ...rules.map(({ text }) => `  - ${text.replace(/\s+/g, ' ')}`),
  ];
  const kept: string[] = [];
  let length = 0;
  for (const line of lines) {
    length += line.length + 1;
    if (length > TEXT_MAX) return [...kept, '- The rest is on the Agents page under Policy.', ''].join('\n');
    kept.push(line);
  }
  return [...kept, ''].join('\n');
}

/** The operator's policy, and each project that has a file of its own. */
export function policyScopes(): PolicyScope[] {
  const projects = listProjectsSync().filter(({ config }) => existsSync(fleetPolicyFile(config.path))).map(({ key, config }) => ({ projectKey: key, projectPath: config.path }));
  return [...(existsSync(fleetPolicyFile(null)) ? [OPERATOR_SCOPE] : []), ...projects];
}

/** In one step, so a reader never sees half of it. */
export async function writeIfChanged(file: string, text: string): Promise<void> {
  if (await readFile(file, 'utf8').catch(() => null) === text) return;
  await mkdir(dirname(file), { recursive: true });
  const draft = `${file}.${randomUUID()}.tmp`;
  await writeFile(draft, text, { mode: 0o600 });
  await rename(draft, file);
}

/** Checks each scope that has a file, with one look at the directory. */
export async function loadPolicies(directory: () => Promise<readonly PolicyTarget[]>): Promise<{ loaded: LoadedPolicy[]; targets: readonly PolicyTarget[] }> {
  const scopes = policyScopes();
  const targets = scopes.length === 0 ? [] : await directory();
  const loaded: LoadedPolicy[] = [];
  for (const scope of scopes) loaded.push(await loadPolicy(scope, async () => targets));
  return { loaded, targets };
}

/** Writes the text of each scope that has a file, and takes away the text of a scope that has none any more. */
export async function writePolicyTables(directory: () => Promise<readonly PolicyTarget[]>): Promise<LoadedPolicy[]> {
  const { loaded, targets } = await loadPolicies(directory);
  const files = new Set(loaded.map(({ scope }) => fleetPolicyTableFile(scope.projectKey)));
  const folder = dirname(fleetPolicyTableFile(null));
  for (const name of await readdir(folder).catch(() => [])) {
    const file = join(folder, name);
    if (name.endsWith('.md') && !files.has(file)) await rm(file, { force: true });
  }
  for (const policy of loaded) await writeIfChanged(fleetPolicyTableFile(policy.scope.projectKey), policyMarkdown(policyTable(policy, targets, ({ kind }) => kind === 'role')));
  return loaded;
}
