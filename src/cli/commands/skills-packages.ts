/**
 * Skills that come with a project's npm packages (PAN-7837).
 *
 *   pan skills packages [--project <key> | --issue <id>] [--json]
 *   pan skills pack add <tanstack | npm:<name or @scope/*>> [--project <key> | --issue <id>] [--yes]
 *   pan skills pack update <id> [--project <key> | --issue <id>] [--yes]
 *
 * `skills.ts` loads this module lazily and passes its preview in as `confirm`.
 */
import chalk from 'chalk';
import type { PackageProject } from '../../lib/skill-packs/npm-pack.js';
import type { ConfirmPack } from '../../lib/skill-packs/sources.js';
import { exitCli } from '../exit.js';

export interface PackageScopeOptions {
  project?: string;
  issue?: string;
}

/** The options of `pack add` and `pack update` that only some packs use. */
interface PackSourceOptions extends PackageScopeOptions {
  ref?: string;
  adapter?: string;
  group?: string;
}

/** The project and checkout the options name; without options, those of the current directory. Exits 1 when there is none. */
async function packageProject(options: PackageScopeOptions): Promise<PackageProject> {
  const [{ findProject, projectForIssue }, { resolveProjectKeyForCwdAsync }, { findWorkspacePath }, { packageRootFor }] = await Promise.all([
    import('../../lib/skill-overrides/issue-file.js'),
    import('../../lib/projects.js'),
    import('../../lib/lifecycle/workspace-lookup.js'),
    import('../../lib/skill-packs/npm-pack.js'),
  ]);
  if (options.project && options.issue) {
    console.error(chalk.red('use either --project or --issue, not both'));
    return exitCli(1);
  }
  if (options.issue) {
    const owner = await projectForIssue(options.issue.toUpperCase());
    const workspace = owner ? findWorkspacePath(owner.project.path, options.issue.toLowerCase()) : null;
    if (owner && workspace) return { key: owner.projectKey, root: workspace };
    console.error(chalk.red(owner ? `issue ${options.issue} has no workspace` : `no registered project owns issue ${options.issue}`));
    return exitCli(1);
  }
  if (options.project) {
    const project = await findProject(options.project);
    if (project) return { key: options.project, root: project.path };
    console.error(chalk.red(`unknown project: ${options.project}`));
    return exitCli(1);
  }
  const key = await resolveProjectKeyForCwdAsync(process.cwd());
  const project = key ? await findProject(key) : null;
  if (key && project) return { key, root: await packageRootFor(process.cwd(), project.path) };
  console.error(chalk.red('the current directory is in no registered project; name one with --project <key>'));
  return exitCli(1);
}

/** `pan skills packages`: every package the project names that holds skills, and what is not loaded. */
export async function skillsPackagesCommand(options: PackageScopeOptions & { json?: boolean }): Promise<void> {
  const project = await packageProject(options);
  const { packageRows, readInstalledPackageSkills } = await import('../../lib/skill-packs/npm-packages.js');
  const rows = { project: project.key, ...packageRows(await readInstalledPackageSkills(project.root)) };
  if (options.json) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  const describe = (pkg: { name: string; version: string | null; license: string | null }): string =>
    `${pkg.name} ${pkg.version ?? '(no version)'}  ${pkg.license ?? 'no licence stated'}`;
  console.log(chalk.bold(`\nSkills from npm packages of ${project.key} (${rows.packages.length})\n`));
  if (rows.packages.length === 0) console.log('No installed package this project names holds skills.');
  for (const pkg of rows.packages) {
    console.log(`${chalk.bold(pkg.name)} ${pkg.version ?? '(no version)'}  ${pkg.license ?? 'no licence stated'}`);
    console.log(`  ${pkg.skills.join(', ')}`);
  }
  if (rows.broughtAlong.length > 0) {
    console.log('\nFound, not loaded (brought along by the packages above):');
    for (const pkg of rows.broughtAlong) console.log(`  ${describe(pkg)}`);
  }
  if (rows.refused.length > 0) {
    console.log('\nNot read:');
    for (const { name, reason } of rows.refused) console.log(`  ${name}: ${reason}`);
  }
  if (rows.packages.length > 0) {
    console.log(chalk.dim(`\nNothing here loads by itself. Add it with: pan skills pack add npm:<name or @scope/*> --project ${project.key}`));
  }
}

/** D-14: text from npm packages needs a person. The dashboard routes are the boundary; this only stops accidents. */
async function refuseAgent(): Promise<void> {
  if (!process.env['OVERDECK_AGENT_ID']?.trim() && !process.env['OVERDECK_CONVERSATION']?.trim()) return;
  console.error(chalk.red(
    'Only a person can confirm skills from npm packages. Ask the user to open Skills in the settings of the project in the dashboard and use "Skills from npm packages".',
  ));
  return exitCli(1);
}

/** Name the options a pack does not use. A group passes its options to every member, so it says nothing. */
function noteUnusedOptions(id: string, options: PackSourceOptions, npm: boolean): void {
  if (options.group) return;
  for (const name of npm ? (['ref', 'adapter'] as const) : (['project', 'issue'] as const)) {
    if (options[name] === undefined) continue;
    const why = npm ? 'comes from installed npm packages' : 'comes from git and is the same for every project';
    console.log(chalk.yellow(`--${name} is not used: ${id} ${why}.`));
  }
}

/**
 * Confirm the installed text of an npm package pack for a project. 'unchanged' when it is confirmed already.
 * Returns null when `spec` names no npm package pack, so the caller goes on with git.
 */
export async function confirmPackages(
  spec: string,
  options: PackSourceOptions,
  confirmFor: (id: string, project: PackageProject) => Promise<ConfirmPack>,
): Promise<{ outcome: 'written' | 'declined' | 'unchanged'; id: string; project: string } | null> {
  const { resolvePackagePack, confirmPackagePack } = await import('../../lib/skill-packs/npm-pack.js');
  const ref = await resolvePackagePack(spec);
  noteUnusedOptions(ref?.id ?? spec, options, ref !== null);
  if (!ref) return null;
  await refuseAgent();
  const project = await packageProject(options);
  const result = await confirmPackagePack(ref, project, await confirmFor(ref.id, project));
  return { outcome: result.written ? 'written' : result.upToDate ? 'unchanged' : 'declined', id: ref.id, project: project.key };
}

/** `pan skills pack sync` for one npm package pack; throws when a project's confirmed text is not installed. */
export async function syncPackages(id: string): Promise<{ commit: string }> {
  const [{ syncPackagePack }, { findProject }] = await Promise.all([
    import('../../lib/skill-packs/npm-pack.js'),
    import('../../lib/skill-overrides/issue-file.js'),
  ]);
  const { commit, missing } = await syncPackagePack(id, async (key) => (await findProject(key))?.path ?? null);
  if (missing.length > 0) {
    throw new Error(
      `${id}: the confirmed text is not installed in ${missing.join(', ')}; review what is installed with ` +
        `pan skills pack update ${id} --project ${missing[0]}`,
    );
  }
  return { commit };
}
