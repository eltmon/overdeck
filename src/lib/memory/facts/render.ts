/**
 * Launch-time index for curated memory facts (PAN-3957). Nothing here is
 * stored: the index is rendered from frontmatter at every launch (store.ts
 * holds the files). Three stores render in order: project, operator (synced
 * across machines when it is a git checkout, PAN-4578) and machine (never
 * synced). The launch path never touches the network. Memory never breaks a
 * launch (D9): every reader error is caught and reported with console.warn,
 * and rendering returns ''. Always facts (PAN-5358 FR-9) lead each store's
 * list, ahead of the existing type/updated/id order. A project fact whose cited
 * lines changed is marked `[recheck]` (PAN-7923); that check only reads files.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { resolveCheckoutRoot } from '../../pan-dir/paths.js';
import { factsToRecheck } from './citation-check.js';
import {
  isActiveFact,
  machineMemoryDir,
  type MemoryFact,
  type MemoryFactScope,
  type MemoryFactType,
  projectMemoryDir,
  readMemoryFactsSync,
  userMemoryDir,
} from './store.js';

export const PROJECT_MEMORY_CHAR_BUDGET = 12_000;
export const OPERATOR_MEMORY_CHAR_BUDGET = 4_000;
export const MACHINE_MEMORY_CHAR_BUDGET = 2_000;

interface SectionText {
  readonly heading: string;
  readonly sourceSuffix: string;
  readonly showHint: string;
  readonly listHint: string;
}

// PAN-4578 D4: per-scope section text. The operator store says whether it is
// synced; that check is a local existsSync, never a git or network call.
function sectionText(scope: MemoryFactScope, dir: string): SectionText {
  switch (scope) {
    case 'project':
      return {
        heading: '## Project memory',
        sourceSuffix: 'curated and committed with this repository',
        showHint: 'pan memory show <id>',
        listHint: 'pan memory list',
      };
    case 'user':
      return {
        heading: '## Operator memory',
        sourceSuffix: existsSync(join(dir, '.git'))
          ? 'synced across your machines by pan memory sync'
          : 'not synced; pan memory sync --setup <git-url> shares it across machines',
        showHint: 'pan memory show --user <id>',
        listHint: 'pan memory list --user',
      };
    case 'machine':
      return {
        heading: '## Machine memory',
        sourceSuffix: 'this machine only, never synced',
        showHint: 'pan memory show --machine <id>',
        listHint: 'pan memory list --machine',
      };
  }
}

const RECHECK_LEGEND = '[recheck]: the code that this fact cites has changed, so it may be out of date; check it before you rely on it.';

const TYPE_RANK: Record<MemoryFactType, number> = { feedback: 0, project: 1, reference: 2, user: 3 };

function compareFacts(a: MemoryFact, b: MemoryFact): number {
  if (a.always !== b.always) return a.always ? -1 : 1;
  if (TYPE_RANK[a.type] !== TYPE_RANK[b.type]) return TYPE_RANK[a.type] - TYPE_RANK[b.type];
  if (a.updated !== b.updated) {
    if (a.updated === null) return 1;
    if (b.updated === null) return -1;
    return b.updated.localeCompare(a.updated);
  }
  return a.id.localeCompare(b.id);
}

export function renderMemoryIndexSection(input: {
  scope: MemoryFactScope;
  dir: string;
  facts: readonly MemoryFact[];
  budget: number;
  /** PAN-7923: ids of facts whose cited evidence changed or is gone. */
  recheck?: ReadonlySet<string>;
}): string {
  const active = input.facts.filter(isActiveFact);
  if (active.length === 0) return '';

  const sorted = [...active].sort(compareFacts);
  const { heading, sourceSuffix, showHint, listHint } = sectionText(input.scope, input.dir);

  const header = [
    heading,
    '',
    `Source: ${input.dir} (${active.length} active facts, ${sourceSuffix})`,
    `One line per fact. Open the fact (\`${showHint}\`) before relying on its details.`,
    'Record a new durable fact with `pan memory add`; never write harness-native memory.',
    '',
  ];

  const lines: string[] = [];
  let marked = false;
  let used = header.join('\n').length + 1;
  let stopIndex = sorted.length;
  for (let i = 0; i < sorted.length; i += 1) {
    const fact = sorted[i];
    const recheck = input.recheck?.has(fact.id) === true;
    const line = `- ${fact.type}/${fact.id}: ${recheck ? '[recheck] ' : ''}${fact.description}`;
    const added = line.length + 1 + (recheck && !marked ? RECHECK_LEGEND.length + 1 : 0);
    if (used + added > input.budget - 80) {
      stopIndex = i;
      break;
    }
    lines.push(line);
    used += added;
    marked ||= recheck;
  }
  if (marked) header.splice(-1, 0, RECHECK_LEGEND);
  const omitted = sorted.length - stopIndex;
  if (omitted > 0) lines.push(`- … ${omitted} more facts: run \`${listHint}\``);

  return [...header, ...lines].join('\n');
}

/** Marks are a hint: when the check fails, the index renders without them. */
function safeFactsToRecheck(projectRoot: string, facts: readonly MemoryFact[]): Set<string> {
  try {
    return factsToRecheck(resolveCheckoutRoot(projectRoot), facts);
  } catch (error) {
    console.warn(`[memory] cited evidence not checked: ${error instanceof Error ? error.message : String(error)}`);
    return new Set();
  }
}

export function renderManagedMemorySections(
  projectRoot: string | null,
  opts?: { userDir?: string; machineDir?: string },
): string {
  try {
    const sections: string[] = [];

    if (projectRoot !== null) {
      const dir = projectMemoryDir(projectRoot);
      const { facts } = readMemoryFactsSync(dir, 'project');
      const recheck = safeFactsToRecheck(projectRoot, facts);
      const section = renderMemoryIndexSection({ scope: 'project', dir, facts, budget: PROJECT_MEMORY_CHAR_BUDGET, recheck });
      if (section) sections.push(section);
    }

    const userDir = opts?.userDir ?? userMemoryDir();
    const { facts: userFacts } = readMemoryFactsSync(userDir, 'user');
    const userSection = renderMemoryIndexSection({
      scope: 'user',
      dir: userDir,
      facts: userFacts,
      budget: OPERATOR_MEMORY_CHAR_BUDGET,
    });
    if (userSection) sections.push(userSection);

    const machineDir = opts?.machineDir ?? machineMemoryDir();
    const { facts: machineFacts } = readMemoryFactsSync(machineDir, 'machine');
    const machineSection = renderMemoryIndexSection({
      scope: 'machine',
      dir: machineDir,
      facts: machineFacts,
      budget: MACHINE_MEMORY_CHAR_BUDGET,
    });
    if (machineSection) sections.push(machineSection);

    return sections.join('\n\n---\n\n');
  } catch (error) {
    console.warn(`[memory] facts unavailable: ${error instanceof Error ? error.message : String(error)}`);
    return '';
  }
}
