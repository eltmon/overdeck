/**
 * The list of playbooks that a coordinator reads (PAN-8214). `pan sync` writes one text for the operator, and one for each
 * project that has playbooks, packs or a policy of its own; `context-layers/materialize.ts` adds it to the context of a session.
 *
 * The text names each playbook with its version and where it came from. It is there to be looked at. A run reads the files, the
 * agents and the policy again, so a text that is old starts nothing wrong.
 */
import { existsSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { PlaybookField, PlaybookOrigin } from '@overdeck/contracts';

import { fleetPlaybooksTableFile, fleetPolicyFile } from '../context-layers/layers.js';
import { listProjectsSync } from '../projects.js';
import { type LoadedPlaybooks, loadPlaybooks, type PlaybookLook, readPlaybooks } from './playbooks-load.js';
import { operatorTargets } from './playbooks-validate.js';
import type { PolicyTarget } from './policy-compile.js';
import { OPERATOR_SCOPE, type PolicyScope } from './policy-load.js';
import { writeIfChanged } from './policy-table.js';

const TEXT_MAX = 6_000;
const cell = (text: string): string => text.replace(/\|/g, '\\|');
const inputText = ({ name, type, options, optional }: PlaybookField): string => `${name} (${type === 'choice' ? options.join(' or ') : type}${optional ? ', optional' : ''})`;

/** In words: whose it is, and for a pack at which commit. */
export const originText = ({ kind, pack }: PlaybookOrigin): string => (kind === 'pack' ? `skill pack ${pack!.id} at ${pack!.commit.slice(0, 12)}` : kind === 'project' ? 'this project' : 'the operator');

export function playbooksMarkdown({ playbooks }: Pick<LoadedPlaybooks, 'playbooks'>): string {
  const lines = [
    '## Playbooks: jobs in several steps',
    '',
    'Start one with `start_playbook` and its id, or with a kind of work that only one playbook has. Overdeck then gives each step to an agent with the right capabilities, checks the evidence and goes on. Do not do the steps yourself. `preview_playbook` shows who would get each step and starts nothing.',
    '',
    '| Playbook | For | Inputs | Steps | Version | From |',
    '| --- | --- | --- | --- | --- | --- |',
    ...playbooks.map(({ id, definition, origin, version }) => `| \`${id}\`: ${cell(definition.title)} | ${definition.match.map(cell).join(', ') || 'only by its id'} | ${cell(definition.inputs.map(inputText).join(', ')) || 'none'} | ${definition.steps.map((step) => step.id).join(', ')} | ${version?.revision ?? 'has an error, does not run'} | ${originText(origin)} |`),
  ];
  const kept: string[] = [];
  let length = 0;
  for (const line of lines) {
    length += line.length + 1;
    if (length > TEXT_MAX) return [...kept, '', '`list_playbooks` has the rest.', ''].join('\n');
    kept.push(line);
  }
  return [...kept, ''].join('\n');
}

/** The operator, and each project for which something else counts. */
async function playbookScopes(): Promise<PolicyScope[]> {
  const files = async (scope: PolicyScope): Promise<string[]> => (await readPlaybooks(scope)).map(({ origin }) => origin.file);
  const shared = await files(OPERATOR_SCOPE);
  const scopes: PolicyScope[] = [OPERATOR_SCOPE];
  for (const { key, config } of listProjectsSync()) {
    const scope = { projectKey: key, projectPath: config.path };
    const own = await files(scope);
    const differs = own.join('\n') !== shared.join('\n') || (own.length > 0 && existsSync(fleetPolicyFile(config.path)));
    if (differs) scopes.push(scope);
  }
  return scopes;
}

/** Checks the playbooks of each scope, with one look at the agents. */
export async function loadAllPlaybooks(directory: () => Promise<readonly PolicyTarget[]>): Promise<LoadedPlaybooks[]> {
  let once: Promise<readonly PolicyTarget[]> | undefined;
  const look: PlaybookLook = { everyone: () => (once ??= directory()), visible: operatorTargets };
  const loaded: LoadedPlaybooks[] = [];
  for (const scope of await playbookScopes()) loaded.push(await loadPlaybooks(scope, look));
  return loaded;
}

/** Writes the text of each scope, and takes away the text of a scope that is not different any more. */
export async function writePlaybookTables(directory: () => Promise<readonly PolicyTarget[]>): Promise<LoadedPlaybooks[]> {
  const loaded = await loadAllPlaybooks(directory);
  // A project that turned a pack off has an empty text: without one it would get the text of the operator.
  const written = loaded.filter(({ scope, playbooks }) => scope.projectKey !== null || playbooks.length > 0);
  const files = new Set(written.map(({ scope }) => fleetPlaybooksTableFile(scope.projectKey)));
  const folder = dirname(fleetPlaybooksTableFile(null));
  for (const name of await readdir(folder).catch(() => [])) {
    const file = join(folder, name);
    if (name.endsWith('.md') && !files.has(file)) await rm(file, { force: true });
  }
  for (const one of written) await writeIfChanged(fleetPlaybooksTableFile(one.scope.projectKey), one.playbooks.length === 0 ? '' : playbooksMarkdown(one));
  return loaded;
}
