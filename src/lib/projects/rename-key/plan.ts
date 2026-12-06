/**
 * PAN-6230 FR-2: validate a project key rename and collect every step's
 * preflight, without writing anything. A dry run is exactly this plan.
 *
 * Rules (PRD decisions 6 and NFR-3):
 * - the new key matches NEW_KEY_PATTERN (the strictest store, Fly VM names,
 *   allows no dots or upper case);
 * - it must not equal, ignoring case, another project's key or display name
 *   (it may equal the project's own display name);
 * - a non-dry run refuses while the dashboard answers, because the server
 *   caches memory database handles per project id and re-seeds projects at boot;
 * - resume mode: the old key is gone and the project that now lists it in
 *   `former_keys` is the new key, so an earlier run committed the registry and
 *   this run finishes the remaining steps.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';

import { findProjectByFormerKey } from '../former-keys.js';
import {
  ProjectKeyRenameError,
  type RenameKeyContext,
  type RenameKeyStep,
  type RenameKeyStepPreflight,
} from './types.js';

export const NEW_KEY_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export interface RenameKeyPlan {
  ctx: RenameKeyContext;
  rows: RenameKeyStepPreflight[];
  refusals: string[];
}

export interface PlanProjectKeyRenameOptions {
  dryRun: boolean;
  steps: readonly RenameKeyStep[];
  overdeckHome: string;
  /** True when a dashboard answers on this machine. Defaults to probing `GET /api/health`. */
  dashboardAnswers?: () => Promise<boolean>;
}

/** The `projects` map of `<overdeckHome>/projects.yaml`, read raw (no cache, no normalization). */
export async function readRegistryProjects(overdeckHome: string): Promise<Record<string, unknown>> {
  let content: string;
  try {
    content = await readFile(join(overdeckHome, 'projects.yaml'), 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  const parsed = parseYaml(content) as { projects?: unknown } | null;
  const projects = parsed?.projects;
  return projects && typeof projects === 'object' && !Array.isArray(projects) ? (projects as Record<string, unknown>) : {};
}

/** Any HTTP answer from the dashboard counts; a request that never connects means it is stopped. */
async function probeDashboard(): Promise<boolean> {
  const { AgentCredentialError, dashboardFetch } = await import('../../dashboard-client/agent-credential.js');
  try {
    await dashboardFetch('/api/health', { method: 'GET', signal: AbortSignal.timeout(3_000) });
    return true;
  } catch (error) {
    if (error instanceof AgentCredentialError) throw error;
    return false;
  }
}

function displayNameOf(entry: unknown): string | null {
  if (!entry || typeof entry !== 'object') return null;
  const name = (entry as Record<string, unknown>)['name'];
  return typeof name === 'string' ? name : null;
}

function validateKeys(oldKey: string, newKey: string, projects: Record<string, unknown>): void {
  if (!NEW_KEY_PATTERN.test(newKey)) {
    throw new ProjectKeyRenameError(
      'invalid',
      `invalid key "${newKey}": use 1-64 lower-case letters, digits, "-" or "_", starting with a letter or digit`,
    );
  }
  if (oldKey === newKey) throw new ProjectKeyRenameError('invalid', `the new key equals the old key "${oldKey}"`);
  const wanted = newKey.toLowerCase();
  for (const [key, entry] of Object.entries(projects)) {
    if (key === oldKey) continue;
    if (key.toLowerCase() === wanted) {
      throw new ProjectKeyRenameError('conflict', `a project is already registered as "${key}"`);
    }
    const name = displayNameOf(entry);
    if (name !== null && name.toLowerCase() === wanted) {
      throw new ProjectKeyRenameError('conflict', `project "${key}" already has the display name "${name}"`);
    }
  }
}

export async function planProjectKeyRename(
  oldKey: string,
  newKey: string,
  opts: PlanProjectKeyRenameOptions,
): Promise<RenameKeyPlan> {
  const projects = await readRegistryProjects(opts.overdeckHome);
  const resume = !(oldKey in projects) && findProjectByFormerKey(projects, oldKey) === newKey;
  if (!resume) {
    if (!(oldKey in projects)) throw new ProjectKeyRenameError('not-found', `no project is registered as "${oldKey}"`);
    validateKeys(oldKey, newKey, projects);
  }
  if (!opts.dryRun && (await (opts.dashboardAnswers ?? probeDashboard)())) {
    throw new ProjectKeyRenameError(
      'dashboard-running',
      'the dashboard is running: stop it with `pan down`, run the rename, then start it with `pan up`',
    );
  }
  const ctx: RenameKeyContext = { oldKey, newKey, overdeckHome: opts.overdeckHome, resume };
  const rows: RenameKeyStepPreflight[] = [];
  for (const step of opts.steps) rows.push(await step.preflight(ctx));
  const refusals = rows.flatMap((row) => (row.refusal ? [`${row.step}: ${row.refusal}`] : []));
  return { ctx, rows, refusals };
}
