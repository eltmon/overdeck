/**
 * What a registered project still needs before an issue can run in it (PAN-8059): a tracker, and quality
 * gates that can pass. The sentences live here, so the command line and the Add-project dialog show the
 * same text. Files are read asynchronously, and a file that cannot be read counts as absent, so a gap
 * never fails a registration.
 */
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { resolveVerificationTestsModeDecision, type WorkflowFile } from '../cloister/verification-tests-mode.js';
import { namedIssueTracker } from '../project-tracker-type.js';
import { getIssuePrefix, listProjectsAsync, updateProjectsConfigAsync, type ProjectConfig } from '../projects.js';
import { expandHome } from './path-containment.js';

const CHECKS = ['typecheck', 'lint', 'test'] as const;

export interface FittingGate {
  name: (typeof CHECKS)[number];
  command: string;
}

export interface ProjectSetupGaps {
  /** What to do about the missing tracker, or null when the project names one. */
  tracker: string | null;
  /** Why the default gates cannot pass and the gates that fit, or null when nothing has to change. */
  gates: { message: string; fitting: FittingGate[] } | null;
}

export type ScriptGatesResult = 'written' | 'already-set' | 'none-fit';

const isMultiRepo = (project: ProjectConfig): boolean =>
  project.workspace?.type === 'polyrepo' || (project.workspace?.repos?.length ?? 0) > 1;

/** An empty map uses the default gates, as verification does. */
const hasOwnGates = (project: ProjectConfig): boolean => Object.keys(project.quality_gates ?? {}).length > 0;

/** The text of a regular file, or null. A link to a device or a pipe in a cloned repository is not read. */
async function readRegularFile(path: string): Promise<string | null> {
  try {
    return (await stat(path)).isFile() ? await readFile(path, 'utf8') : null;
  } catch {
    return null;
  }
}

/** The check scripts of package.json as gates, or null without a package.json. */
async function scriptGates(root: string): Promise<FittingGate[] | null> {
  const text = await readRegularFile(join(root, 'package.json'));
  if (text === null) return null;
  let scripts: Record<string, unknown> = {};
  try {
    scripts = (JSON.parse(text) as { scripts?: Record<string, unknown> } | null)?.scripts ?? {};
  } catch { /* no scripts can run from a package.json that does not parse */ }
  return CHECKS.filter((name) => {
    const script = scripts[name];
    // `npm init` writes a test script that only fails.
    return typeof script === 'string' && script.trim() !== '' && !(name === 'test' && script.includes('no test specified'));
  }).map((name) => ({ name, command: `npm run ${name}` }));
}

/** Whether verification runs the test gate on this computer, by the rule that verification itself uses. */
async function testsRunHere(project: ProjectConfig, root: string): Promise<boolean> {
  const dir = join(root, '.github', 'workflows');
  const names = (await readdir(dir).catch(() => [])).filter((name) => /\.ya?ml$/.test(name)).sort();
  const files: WorkflowFile[] = [];
  for (const name of names) {
    const content = await readRegularFile(join(dir, name));
    if (content !== null) files.push({ name, content });
  }
  return resolveVerificationTestsModeDecision(project, { readWorkflowFiles: () => files, fileExists: () => false }).mode === 'local';
}

function trackerGap(project: ProjectConfig): string | null {
  if (namedIssueTracker(project) !== null) return null;
  const prefix = getIssuePrefix(project);
  return `This project names no issue tracker, so Overdeck looks for its ${prefix ? `${prefix} ` : ''}issues in Linear. An issue needs a tracker before work on it can start. If they are elsewhere, set tracker in projects.yaml: github with github_repo: owner/repo, gitlab with gitlab_repo, jira, or rally with rally_project.`;
}

async function gatesGap(project: ProjectConfig, root: string): Promise<ProjectSetupGaps['gates']> {
  if (isMultiRepo(project) || hasOwnGates(project)) return null;
  const found = await scriptGates(root);
  const fitting = found ?? [];
  const missing = (['typecheck', 'lint'] as const).filter((name) => !fitting.some((gate) => gate.name === name));
  const sentences: string[] = [];
  if (missing.length > 0) {
    sentences.push(
      'This project sets no quality_gates, so verification runs npm run typecheck and npm run lint.',
      found === null
        ? 'This folder has no package.json, so every issue would fail there.'
        : `package.json has no ${missing.join(' or ')} script, so every issue would fail there.`,
    );
  } else if (await testsRunHere(project, root)) {
    sentences.push(
      "This project sets no quality_gates, so verification runs Overdeck's default gates.",
      "The default test gate also runs Overdeck's own dashboard tests, so it fails here.",
    );
  } else {
    return null;
  }
  if (fitting.length === 0) sentences.push('Set quality_gates in projects.yaml to the commands that check this project.');
  return { message: sentences.join(' '), fitting };
}

/** No issue can run in a plain folder, so it has no gaps. */
async function runsIssues(project: ProjectConfig, root: string): Promise<boolean> {
  return isMultiRepo(project) || stat(join(root, '.git')).then(() => true, () => false);
}

export async function findProjectSetupGaps(project: ProjectConfig): Promise<ProjectSetupGaps> {
  const root = expandHome(project.path);
  if (!await runsIssues(project, root)) return { tracker: null, gates: null };
  return { tracker: trackerGap(project), gates: await gatesGap(project, root) };
}

/** Writes the fitting gates of a registered project, unless it has its own. */
export async function writeFittingGates(key: string): Promise<ScriptGatesResult> {
  const project = (await listProjectsAsync()).find((entry) => entry.key === key)?.config;
  if (!project) throw new Error(`Unknown project: ${key}`);
  const root = expandHome(project.path);
  const fitting = isMultiRepo(project) || !await runsIssues(project, root) ? [] : await scriptGates(root) ?? [];
  return updateProjectsConfigAsync<ScriptGatesResult>((config) => {
    const current = config.projects[key];
    if (!current) throw new Error(`Unknown project: ${key}`);
    // Looked up under the write lock: another writer may have set them.
    if (hasOwnGates(current)) return { config, result: 'already-set', changed: false };
    if (fitting.length === 0) return { config, result: 'none-fit', changed: false };
    config.projects[key] = { ...current, quality_gates: Object.fromEntries(fitting.map(({ name, command }) => [name, { command }])) };
    return { config, result: 'written', changed: true };
  });
}
