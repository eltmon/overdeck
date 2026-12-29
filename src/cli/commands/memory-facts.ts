/** `pan memory add|edit|show|list|retire` (PAN-3957): curated repo-owned fact CRUD. */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { Command } from 'commander';
import chalk from 'chalk';
import {
  defaultFactTitle,
  isActiveFact,
  machineMemoryDir,
  matchMemoryFacts,
  MEMORY_FACT_TYPES,
  type MemoryFact,
  parseMemoryFact,
  type MemoryFactScope,
  type MemoryFactType,
  projectMemoryDir,
  readMemoryFactsSync,
  removeMemoryFact,
  userMemoryDir,
  writeMemoryFact,
  writeSupersedingFact,
} from '../../lib/memory/facts/store.js';
import {
  isOperatorMemorySynced,
  syncOperatorMemory,
  type OperatorMemorySyncOutcome,
} from '../../lib/memory/facts/operator-sync.js';
import { refreshStoreVectorsBestEffort } from '../../lib/memory/facts/vectors.js';
import { findProjectByPath, getProjectSync } from '../../lib/projects.js';
import { resolveCheckoutRoot, resolvePlanHome } from '../../lib/pan-dir/paths.js';
import type { CitationLookups } from '../../lib/memory/facts/citation-resolve.js';
import { exitCli } from '../exit.js';
import { formatSyncOutcome } from './memory-sync.js';

const execFileAsync = promisify(execFile);
const PROJECT_MEMORY_RELATIVE = '.overdeck/memory';
/** A path that need not exist: ignored only when a rule covers all of `.overdeck/` (PAN-6989). */
const OVERDECK_DIR_PROBE = '.overdeck/ignore-probe';

/** D11: refuse writing into a gitignored project store; resolve means ignored. */
export async function defaultCheckIgnored(root: string, relativePath: string): Promise<boolean> {
  try {
    await execFileAsync('git', ['-C', root, 'check-ignore', '-q', relativePath]);
    return true;
  } catch (err) {
    const code = (err as { code?: number }).code;
    if (code === 1) return false;
    console.error(chalk.yellow(`warning: git check-ignore failed on ${root}; proceeding`));
    return false;
  }
}

/**
 * PAN-6989: the refusal for a git-ignored project store. Git cannot re-include a path under an
 * excluded directory, so a rule on `.overdeck/` itself needs the directory re-included first.
 */
async function ignoredStoreRefusal(
  id: string,
  root: string,
  checkIgnored: (root: string, relativePath: string) => Promise<boolean>,
): Promise<string> {
  const wholeDirectory = await checkIgnored(root, OVERDECK_DIR_PROBE);
  const exception = [
    ...(wholeDirectory ? ['!.overdeck/', '.overdeck/*'] : []),
    `!${PROJECT_MEMORY_RELATIVE}/`,
    `!${PROJECT_MEMORY_RELATIVE}/*.md`,
  ];
  return [
    `Not saved: ${PROJECT_MEMORY_RELATIVE}/${id}.md is git-ignored in ${root}, so no fact was written.`,
    `If you own this repo, append these lines to the end of ${root}/.gitignore and run the command again:`,
    ...exception.map((line) => `  ${line}`),
    'If you do not, add --user (your store, for every project) or --machine (this machine only) to the command.',
  ].join('\n');
}

export interface FactTargetFlags {
  project?: string;
  user?: boolean;
  machine?: boolean;
  here?: boolean;
}

export interface FactTarget {
  scope: MemoryFactScope;
  dir: string;
  root: string | null;
  /** PAN-7923: the project or workspace folder that a cited path is relative to; `root` is the plan home inside it. */
  checkoutRoot: string | null;
}

/** Resolve a fact store from `--project|--user|--machine|--here` flags (D4, PAN-4578 D12). */
export function resolveFactTarget(flags: FactTargetFlags, mode: 'read' | 'write'): FactTarget {
  const flagCount = [flags.project !== undefined, flags.user === true, flags.machine === true, flags.here === true]
    .filter(Boolean).length;
  if (flagCount > 1) throw new Error('--project, --user, --machine and --here are mutually exclusive');
  if (mode === 'write' && flags.here) throw new Error('--here is not valid for this command');

  if (flags.user) return { scope: 'user', dir: userMemoryDir(), root: null, checkoutRoot: null };
  if (flags.machine) return { scope: 'machine', dir: machineMemoryDir(), root: null, checkoutRoot: null };

  if (flags.project !== undefined) {
    const project = getProjectSync(flags.project);
    if (!project) throw new Error(`unknown project "${flags.project}"`);
    return projectTarget(project.path);
  }

  const project = findProjectByPath(process.cwd());
  if (!project) throw new Error('not inside a registered project; pass --project <key> or --user');

  const path = mode === 'write' || flags.here ? process.cwd() : project.path;
  return projectTarget(path);
}

function projectTarget(path: string): FactTarget {
  return { scope: 'project', dir: projectMemoryDir(path), root: resolvePlanHome(path), checkoutRoot: resolveCheckoutRoot(path) };
}

export interface FactCiteOptions {
  /** PAN-7923: references to what backs the fact, as typed. */
  cite?: string[];
  /** Injectable for tests; defaults to the tracker, GitHub and conversation lookups. */
  citationLookups?: CitationLookups;
}

const collectCitation = (reference: string, earlier: string[] = []): string[] => [...earlier, reference];

/** Check every `--cite` reference before anything is written; exits 1 on the first one that does not exist. */
async function resolveCiteFlags(target: FactTarget, options: FactCiteOptions): Promise<{ citations: string[]; warnings: string[] } | null> {
  if (options.cite === undefined) return null;
  const { resolveCitations } = await import('../../lib/memory/facts/citation-resolve.js');
  const result = await resolveCitations(options.cite, {
    cwd: process.cwd(),
    checkoutRoot: target.checkoutRoot,
    scope: target.scope,
    lookups: options.citationLookups,
  });
  if (result.ok) return result;
  console.error(chalk.red(`Not saved: ${result.reason}`));
  return exitCli(1);
}

/** PAN-7923 D-9: who writes the fact has the evidence at hand now. */
function printCiteTip(id: string, type: MemoryFactType, options: FactTargetFlags): void {
  if (type !== 'project' && type !== 'reference') return;
  const store = options.user ? ' --user' : options.machine ? ' --machine' : options.project !== undefined ? ` --project ${options.project}` : '';
  const reference = options.user || options.machine ? '<https address>' : '<path>:<line>';
  console.error(`Tip: name what backs this fact, so that others can check it: pan memory edit ${id}${store} --cite ${reference}`);
}

/**
 * D11.4: after a successful `--user` write to a synced operator store, run one
 * sync. The fact is written either way, so the outcome never changes the exit code.
 */
async function syncAfterUserWrite(
  target: FactTarget,
  syncOperator: (() => Promise<OperatorMemorySyncOutcome>) | undefined,
): Promise<OperatorMemorySyncOutcome | undefined> {
  if (target.scope !== 'user' || !isOperatorMemorySynced(target.dir)) return undefined;
  return (syncOperator ?? (() => syncOperatorMemory({ dir: target.dir })))();
}

function printWriteResult(
  file: string,
  verb: 'Wrote' | 'Removed',
  json: boolean | undefined,
  sync: OperatorMemorySyncOutcome | undefined,
  superseded?: readonly string[],
  cited?: { citations: readonly string[]; warnings: readonly string[] } | null,
): void {
  for (const warning of cited?.warnings ?? []) console.error(chalk.yellow(warning));
  if (json) {
    console.log(JSON.stringify({ file, ...(superseded ? { superseded } : {}), ...(cited ? { citations: cited.citations } : {}), ...(sync ? { sync } : {}) }, null, 2));
    return;
  }
  console.log(chalk.green(`✓ ${verb} ${file}`));
  for (const supersededFile of superseded ?? []) console.log(chalk.green(`✓ Marked superseded ${supersededFile}`));
  if (sync) for (const line of formatSyncOutcome(sync).lines) console.log(line);
}

/** `git add` hint for a project-store write: the fact plus every fact it marked superseded (PAN-5360). */
function projectCommitHint(root: string | null, files: readonly string[]): string {
  const paths = files.map((file) => `${PROJECT_MEMORY_RELATIVE}/${basename(file)}`).join(' ');
  return `  Commit it: git -C ${root} add ${paths}`;
}

export interface MemoryFactShowOptions extends FactTargetFlags {}

/** PAN-7923: what backs the fact, each with the address that opens it. */
async function printCitations(checkoutRoot: string | null, citations: readonly string[]): Promise<void> {
  const [{ citationView, newCitationReads }, { dashboardBaseUrl }] = await Promise.all([
    import('../../lib/memory/facts/citation-links.js'),
    import('./fork-client.js'),
  ]);
  const reads = newCitationReads();
  const views = await Promise.all(citations.map((citation) => citationView(checkoutRoot, citation, reads)));
  console.log('Citations:');
  for (const { label, url, path, state } of views) {
    const address = url ?? (path === null ? null : `${dashboardBaseUrl()}${path}`);
    const outdated = state === 'changed' || state === 'gone' ? '  (may be out of date)' : '';
    console.log(`  ${label}${address === null || address === label ? '' : `  ${address}`}${outdated}`);
  }
}

export async function memoryFactShowCommand(id: string, options: MemoryFactShowOptions): Promise<void> {
  let target: FactTarget;
  try {
    target = resolveFactTarget(options, 'read');
  } catch (err) {
    console.error(chalk.red(err instanceof Error ? err.message : String(err)));
    return exitCli(1);
  }

  const file = join(target.dir, `${id}.md`);
  if (!existsSync(file)) {
    console.error(chalk.red(`no fact "${id}" in ${target.dir}`));
    return exitCli(1);
  }
  const raw = readFileSync(file, 'utf8');
  console.log(`Source: ${file}`);
  // PAN-5360 FR-7: attribution and links, each only when set; an unparseable file still prints raw.
  const parsed = parseMemoryFact(file, raw, target.scope);
  if (!('reason' in parsed)) {
    if (parsed.source !== null) console.log(`Attribution: ${parsed.source}`);
    if (parsed.created !== null) console.log(`Created: ${parsed.created}`);
    if (parsed.supersededBy !== null) console.log(`Status: superseded by ${parsed.supersededBy}`);
    else if (parsed.status !== 'active') console.log(`Status: ${parsed.status}`);
    if (parsed.supersedes.length > 0) console.log(`Supersedes: ${parsed.supersedes.join(', ')}`);
    if (parsed.citations.length > 0) await printCitations(target.checkoutRoot, parsed.citations);
  }
  console.log(raw);
}

export interface MemoryFactListOptions extends FactTargetFlags {
  type?: MemoryFactType;
  query?: string;
  review?: boolean;
  /** PAN-5360: list every parsed fact, including superseded and retired ones. */
  all?: boolean;
  json?: boolean;
}

/** PAN-5360 D13: why a listed fact is not active, as a line suffix; '' for an active fact. */
function inactiveSuffix(fact: MemoryFact): string {
  if (fact.supersededBy !== null) return ` [superseded by ${fact.supersededBy}]`;
  if (fact.status !== 'active') return ` [${fact.status}]`;
  if (fact.review.length > 0) return ` [review: ${fact.review.join(', ')}]`;
  return '';
}

export async function memoryFactListCommand(options: MemoryFactListOptions): Promise<void> {
  if (options.review && options.all) {
    console.error(chalk.red('--review and --all are mutually exclusive'));
    return exitCli(1);
  }

  let target: FactTarget;
  try {
    target = resolveFactTarget(options, 'read');
  } catch (err) {
    console.error(chalk.red(err instanceof Error ? err.message : String(err)));
    return exitCli(1);
  }

  const { facts: allFacts, problems } = readMemoryFactsSync(target.dir, target.scope);
  let facts = allFacts;
  if (options.type) facts = facts.filter((fact) => fact.type === options.type);
  if (options.query) facts = matchMemoryFacts(facts, options.query);
  if (options.review) facts = facts.filter((fact) => fact.review.length > 0);
  else if (!options.all) facts = facts.filter(isActiveFact);

  if (options.json) {
    console.log(JSON.stringify({ scope: target.scope, dir: target.dir, facts, problems }, null, 2));
  } else {
    for (const fact of facts) console.log(`${fact.type}/${fact.id}  ${fact.description}${inactiveSuffix(fact)}`);
    if (problems.length > 0) {
      console.log(chalk.red('Problems:'));
      for (const problem of problems) console.log(chalk.red(`  ${problem.file}: ${problem.reason}`));
    }
  }

  if (problems.length > 0) return exitCli(1);
}

export interface MemoryFactAddOptions extends FactTargetFlags, FactCiteOptions {
  type: MemoryFactType;
  title?: string;
  description: string;
  body?: string;
  bodyFile?: string;
  tags?: string;
  always?: boolean;
  /** PAN-5360: free-text attribution (who or what made the rule, and when). */
  source?: string;
  /** PAN-5360: comma-separated ids of facts this one replaces, in the same store. */
  supersedes?: string;
  json?: boolean;
  /** Injectable for tests; defaults to the real `git check-ignore` call (D11). */
  checkIgnored?: (root: string, relativePath: string) => Promise<boolean>;
  /** Injectable for tests; defaults to `syncOperatorMemory` (PAN-4578 D11.4). */
  syncOperator?: () => Promise<OperatorMemorySyncOutcome>;
  /** Injectable for tests; defaults to `refreshStoreVectorsBestEffort` (PAN-5358 FR-13). */
  refreshVectors?: typeof refreshStoreVectorsBestEffort;
}

function parseTags(tags: string | undefined): string[] {
  return tags ? tags.split(',').map((tag) => tag.trim()).filter(Boolean) : [];
}

export async function memoryFactAddCommand(id: string, options: MemoryFactAddOptions): Promise<void> {
  if (options.type === 'user' && !options.user && !options.machine) {
    console.error(chalk.red('user facts go in the operator store: add --user (or --machine for this machine only)'));
    return exitCli(1);
  }
  if (options.body !== undefined && options.bodyFile !== undefined) {
    console.error(chalk.red('--body and --body-file are mutually exclusive'));
    return exitCli(1);
  }

  let target: FactTarget;
  try {
    target = resolveFactTarget(options, 'write');
  } catch (err) {
    console.error(chalk.red(err instanceof Error ? err.message : String(err)));
    return exitCli(1);
  }

  if (target.scope === 'project') {
    const checkIgnored = options.checkIgnored ?? defaultCheckIgnored;
    const ignored = await checkIgnored(target.root as string, `${PROJECT_MEMORY_RELATIVE}/${id}.md`);
    if (ignored) {
      console.error(chalk.red(await ignoredStoreRefusal(id, target.root as string, checkIgnored)));
      return exitCli(1);
    }
  }

  const cited = await resolveCiteFlags(target, options);
  const body = options.body ?? (options.bodyFile ? await readFile(options.bodyFile, 'utf8') : '');
  const today = new Date().toISOString().slice(0, 10);
  const supersedes = parseTags(options.supersedes);
  const fact = {
    id,
    type: options.type,
    title: options.title ?? defaultFactTitle(id),
    description: options.description,
    tags: parseTags(options.tags),
    created: today,
    updated: today,
    source: options.source ?? null,
    citations: cited?.citations ?? [],
    review: [],
    body,
    always: options.always === true,
  };
  let file: string;
  let supersededFiles: string[] = [];
  try {
    if (supersedes.length > 0) {
      ({ file, supersededFiles } = await writeSupersedingFact(target.dir, target.scope, fact, supersedes, { overwrite: false, today }));
    } else {
      file = await writeMemoryFact(target.dir, target.scope, fact);
    }
  } catch (err) {
    console.error(chalk.red(err instanceof Error ? err.message : String(err)));
    return exitCli(1);
  }

  const refreshResult = await (options.refreshVectors ?? refreshStoreVectorsBestEffort)({
    stores: [{ dir: target.dir, scope: target.scope }],
  });
  warnIfVectorRefreshFailed(refreshResult);

  const sync = await syncAfterUserWrite(target, options.syncOperator);
  printWriteResult(file, 'Wrote', options.json, sync, supersedes.length > 0 ? supersededFiles : undefined, cited);
  if (!options.json && target.scope === 'project') console.log(projectCommitHint(target.root, [file, ...supersededFiles]));
  if (cited === null) printCiteTip(id, options.type, options);
  if (!refreshResult.ok && refreshResult.timedOut) return exitCli(0);
}

function warnIfVectorRefreshFailed(result: Awaited<ReturnType<typeof refreshStoreVectorsBestEffort>>): void {
  if (!result.ok) {
    console.error(chalk.yellow(`vector index not refreshed: ${result.reason}; run pan memory reindex`));
  }
}

export interface MemoryFactEditOptions extends FactTargetFlags, FactCiteOptions {
  type?: MemoryFactType;
  title?: string;
  description?: string;
  body?: string;
  bodyFile?: string;
  tags?: string;
  /** PAN-5360: replaces the fact's attribution. */
  source?: string;
  /** PAN-5360: comma-separated ids appended to the fact's supersedes list; each is marked superseded. */
  supersedes?: string;
  clearReview?: boolean;
  always?: boolean;
  json?: boolean;
  /** Injectable for tests; defaults to `syncOperatorMemory` (PAN-4578 D11.4). */
  syncOperator?: () => Promise<OperatorMemorySyncOutcome>;
  /** Injectable for tests; defaults to `refreshStoreVectorsBestEffort` (PAN-5358 FR-13). */
  refreshVectors?: typeof refreshStoreVectorsBestEffort;
}

export async function memoryFactEditCommand(id: string, options: MemoryFactEditOptions): Promise<void> {
  if (options.body !== undefined && options.bodyFile !== undefined) {
    console.error(chalk.red('--body and --body-file are mutually exclusive'));
    return exitCli(1);
  }

  const hasChange = options.type !== undefined || options.title !== undefined || options.description !== undefined
    || options.body !== undefined || options.bodyFile !== undefined || options.tags !== undefined || options.clearReview === true
    || options.always !== undefined || options.source !== undefined || options.supersedes !== undefined || options.cite !== undefined;
  if (!hasChange) {
    console.error(chalk.red('nothing to change; pass a field flag or edit <path> directly'));
    return exitCli(1);
  }

  let target: FactTarget;
  try {
    target = resolveFactTarget(options, 'write');
  } catch (err) {
    console.error(chalk.red(err instanceof Error ? err.message : String(err)));
    return exitCli(1);
  }

  const { facts } = readMemoryFactsSync(target.dir, target.scope);
  const existing = facts.find((fact) => fact.id === id);
  if (!existing) {
    console.error(chalk.red(`no fact "${id}"`));
    return exitCli(1);
  }

  const cited = await resolveCiteFlags(target, options);
  const body = options.body ?? (options.bodyFile ? await readFile(options.bodyFile, 'utf8') : existing.body);
  const tags = options.tags !== undefined ? parseTags(options.tags) : existing.tags;
  const today = new Date().toISOString().slice(0, 10);
  const supersedes = parseTags(options.supersedes);
  // PAN-5360 FR-6: keep created, links, status and unknown keys unless a flag changes them.
  const fact = {
    id,
    type: options.type ?? existing.type,
    title: options.title ?? existing.title,
    description: options.description ?? existing.description,
    tags,
    created: existing.created,
    updated: today,
    source: options.source ?? existing.source,
    citations: cited?.citations ?? existing.citations,
    status: existing.status,
    supersedes: existing.supersedes,
    supersededBy: existing.supersededBy,
    review: options.clearReview ? [] : existing.review,
    extra: existing.extra,
    always: options.always ?? existing.always,
    body,
  };

  let file: string;
  let supersededFiles: string[] = [];
  try {
    if (supersedes.length > 0) {
      ({ file, supersededFiles } = await writeSupersedingFact(target.dir, target.scope, fact, supersedes, { overwrite: true, today }));
    } else {
      file = await writeMemoryFact(target.dir, target.scope, fact, { overwrite: true });
    }
  } catch (err) {
    console.error(chalk.red(err instanceof Error ? err.message : String(err)));
    return exitCli(1);
  }

  const refreshResult = await (options.refreshVectors ?? refreshStoreVectorsBestEffort)({
    stores: [{ dir: target.dir, scope: target.scope }],
  });
  warnIfVectorRefreshFailed(refreshResult);

  const sync = await syncAfterUserWrite(target, options.syncOperator);
  printWriteResult(file, 'Wrote', options.json, sync, supersedes.length > 0 ? supersededFiles : undefined, cited);
  if (!options.json && target.scope === 'project') console.log(projectCommitHint(target.root, [file, ...supersededFiles]));
  if (!refreshResult.ok && refreshResult.timedOut) return exitCli(0);
}

export interface MemoryFactRetireOptions extends FactTargetFlags {
  json?: boolean;
  /** Injectable for tests; defaults to `syncOperatorMemory` (PAN-4578 D11.4). */
  syncOperator?: () => Promise<OperatorMemorySyncOutcome>;
}

export async function memoryFactRetireCommand(id: string, options: MemoryFactRetireOptions): Promise<void> {
  let target: FactTarget;
  try {
    target = resolveFactTarget(options, 'write');
  } catch (err) {
    console.error(chalk.red(err instanceof Error ? err.message : String(err)));
    return exitCli(1);
  }

  let file: string;
  try {
    file = await removeMemoryFact(target.dir, id);
  } catch (err) {
    console.error(chalk.red(err instanceof Error ? err.message : String(err)));
    return exitCli(1);
  }

  const sync = await syncAfterUserWrite(target, options.syncOperator);
  printWriteResult(file, 'Removed', options.json, sync);
  if (options.json) return;
  if (target.scope === 'project') {
    console.log(
      `  Commit it: git -C ${target.root} rm --cached --ignore-unmatch ${PROJECT_MEMORY_RELATIVE}/${id}.md ` +
      `&& git -C ${target.root} commit -m "docs(memory): retire ${id}"`,
    );
  }
}

const MATCHING_FACTS_LIMIT = 5;

export interface MatchingFacts {
  project: MemoryFact[];
  operator: MemoryFact[];
  machine: MemoryFact[];
}

/**
 * Active facts matching `query`, at most MATCHING_FACTS_LIMIT per store
 * (PAN-3957 W6; `here` added by PAN-4940). Resolves the project store the same
 * way `resolveFactTarget(…, 'read')` does, but never errors — outside a
 * project (or with an unknown `--project`) it silently skips the project store.
 */
export function findMatchingFacts(query: string, flags: { project?: string; here?: boolean }): MatchingFacts {
  let project: MemoryFact[] = [];
  try {
    const target = resolveFactTarget(flags, 'read');
    if (target.scope === 'project') {
      const { facts } = readMemoryFactsSync(target.dir, 'project');
      project = matchMemoryFacts(facts.filter(isActiveFact), query).slice(0, MATCHING_FACTS_LIMIT);
    }
  } catch {
    // Not inside a registered project, or an unknown --project key: no project matches.
  }

  const { facts: userFactsAll } = readMemoryFactsSync(userMemoryDir(), 'user');
  const operator = matchMemoryFacts(userFactsAll.filter(isActiveFact), query).slice(0, MATCHING_FACTS_LIMIT);
  const { facts: machineFactsAll } = readMemoryFactsSync(machineMemoryDir(), 'machine');
  const machine = matchMemoryFacts(machineFactsAll.filter(isActiveFact), query).slice(0, MATCHING_FACTS_LIMIT);

  return { project, operator, machine };
}

/** `pan memory search` prints fact matches before observation hits (D13). */
export function printMatchingFacts(query: string, flags: { project?: string }): void {
  const { project: projectFacts, operator: operatorFacts, machine: machineFacts } = findMatchingFacts(query, flags);

  if (projectFacts.length > 0) {
    console.log(chalk.bold('Project memory:'));
    for (const fact of projectFacts) console.log(`  ${fact.type}/${fact.id}: ${fact.description}`);
  }
  if (operatorFacts.length > 0) {
    console.log(chalk.bold('Operator memory:'));
    for (const fact of operatorFacts) console.log(`  ${fact.type}/${fact.id}: ${fact.description}`);
  }
  if (machineFacts.length > 0) {
    console.log(chalk.bold('Machine memory:'));
    for (const fact of machineFacts) console.log(`  ${fact.type}/${fact.id}: ${fact.description}`);
  }
}

export function registerMemoryFactCommands(memory: Command): void {
  memory
    .command('show <id>')
    .description('Print a curated memory fact')
    .option('--project <key>', 'Project key (defaults to the project owning the cwd)')
    .option('--user', 'Read from the operator store (travels with you; synced when set up)')
    .option('--machine', 'Read from the machine store (this machine only)')
    .option('--here', "Read from the cwd checkout's store instead of the primary checkout")
    .action(memoryFactShowCommand);

  memory
    .command('list')
    .description('List curated memory facts')
    .option('--type <type>', `Filter by fact type (${MEMORY_FACT_TYPES.join('|')})`)
    .option('--query <q>', 'Filter by a fact-matching query (see pan memory search)')
    .option('--review', 'Show only facts carrying a review marker (default: active facts only)')
    .option('--all', 'List every fact, including superseded and retired ones')
    .option('--project <key>', 'Project key (defaults to the project owning the cwd)')
    .option('--user', 'List the operator store (travels with you; synced when set up)')
    .option('--machine', 'List the machine store (this machine only)')
    .option('--here', "List the cwd checkout's store instead of the primary checkout")
    .option('--json', 'Output JSON')
    .action(memoryFactListCommand);

  memory
    .command('add <id>')
    .description('Add a curated memory fact')
    .requiredOption('--type <type>', `Fact type (${MEMORY_FACT_TYPES.join('|')})`)
    .requiredOption('--description <text>', 'One-line index description (<= 200 chars)')
    .option('--title <text>', 'Fact title (defaults to the id, dashes as spaces, capitalized)')
    .option('--body <text>', 'Fact body')
    .option('--body-file <path>', 'Read the fact body from a file')
    .option('--tags <a,b>', 'Comma-separated tags')
    .option('--always', 'List this fact first in every launch index and leave it out of prompt-time retrieval')
    .option('--source <text>', 'Who or what made this rule, and when (for example "twitch:alice 2026-11-10 14:20")')
    .option('--supersedes <ids>', 'Comma-separated ids of facts this one replaces; marks them superseded (same store)')
    .option('--cite <reference>', 'What backs this fact: <path>:<lines>, issue:<id>, pr:<number>, commit:<sha>, https://… or conversation:<name>; repeatable', collectCitation)
    .option('--project <key>', 'Project key (defaults to the project owning the cwd)')
    .option('--user', 'Write to the operator store (travels with you; synced when set up)')
    .option('--machine', 'Write to the machine store (this machine only)')
    .option('--json', 'Output JSON')
    .action(memoryFactAddCommand);

  memory
    .command('edit <id>')
    .description('Edit a curated memory fact')
    .option('--type <type>', `Fact type (${MEMORY_FACT_TYPES.join('|')})`)
    .option('--title <text>', 'Fact title')
    .option('--description <text>', 'One-line index description (<= 200 chars)')
    .option('--body <text>', 'Fact body')
    .option('--body-file <path>', 'Read the fact body from a file')
    .option('--tags <a,b>', 'Comma-separated tags')
    .option('--source <text>', 'Replace who or what made this rule, and when')
    .option('--supersedes <ids>', 'Comma-separated ids of facts this one replaces; marks them superseded (same store)')
    .option('--cite <reference>', 'Replace the citations of this fact; same references as add, repeatable', collectCitation)
    .option('--clear-review', 'Remove the review marker, re-activating the fact')
    .option('--always', 'List this fact first in every launch index and leave it out of prompt-time retrieval')
    .option('--no-always', 'Clear the always flag')
    .option('--project <key>', 'Project key (defaults to the project owning the cwd)')
    .option('--user', 'Edit the operator store (travels with you; synced when set up)')
    .option('--machine', 'Edit the machine store (this machine only)')
    .option('--json', 'Output JSON')
    .action(memoryFactEditCommand);

  memory
    .command('retire <id>')
    .description('Remove a curated memory fact (git history is the archive)')
    .option('--project <key>', 'Project key (defaults to the project owning the cwd)')
    .option('--user', 'Retire from the operator store (travels with you; synced when set up)')
    .option('--machine', 'Retire from the machine store (this machine only)')
    .option('--json', 'Output JSON')
    .action(memoryFactRetireCommand);
}
