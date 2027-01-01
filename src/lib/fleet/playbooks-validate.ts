/**
 * Says whether a playbook can run (PAN-8214): its references, and what the agents and the fleet policy of now make of it.
 *
 * The same check runs for a file (`validatePlaybooks`), for a preview and again before each step of a run
 * (`checkDefinition`, for the version that the run keeps). It is a pure function. It starts nothing, and it gives nothing: a
 * playbook that passes still goes through the door of every other delegation, step by step.
 *
 * - A step uses inputs and evidence of earlier steps only. So the order of the file is the order of the run.
 * - Every capability needs an agent that has it, that takes work from whoever asks, and that the policy does not forbid.
 * - `prefer` decides only between agents that are equally good for the policy. One that the policy forbids is an error.
 * - Two playbooks with one id are both refused, so nobody runs the wrong one. Two for one kind of work are allowed; whoever
 *   asks then has to choose.
 */
import type { PlaybookDefinition, PlaybookOrigin, PlaybookProblem, PlaybookStep } from '@overdeck/contracts';

import { type ParsedPlaybook, parsePlaybook, type PlaybookReport, type PlaybookSource, shown } from './playbooks-parse.js';
import { blockersOf, type CompiledPolicy, EVERY_TASK, type PolicyTarget, sameAgent } from './policy-compile.js';

/** An agent as whoever runs the playbook sees it. */
export interface PlaybookTarget extends Pick<PolicyTarget, 'id' | 'name' | 'tags'> {
  /** Why it takes no work from them; null when it does. */
  readonly closed: string | null;
}

export interface PlaybookWorld {
  readonly targets: readonly PlaybookTarget[];
  /** The tags `write:<vendor>` that have an owner. A change goes to the owner, also when the asker does not see that one. */
  readonly writes: ReadonlySet<string>;
  readonly policy: Pick<CompiledPolicy, 'routes' | 'problems'>;
}

export interface CheckedPlaybook {
  readonly id: string;
  readonly origin: PlaybookOrigin;
  readonly definition: PlaybookDefinition;
  /** Whether it can run. */
  readonly valid: boolean;
}

export interface PlaybookCheck {
  /** All that could be read, by id. */
  readonly playbooks: readonly CheckedPlaybook[];
  readonly problems: readonly PlaybookProblem[];
}

/** The agents as the operator sees them, for a check without anybody who asks. */
export const operatorTargets = (targets: readonly PolicyTarget[]): PlaybookTarget[] =>
  targets.map(({ id, name, tags, takesWork }) => ({ id, name, tags, closed: takesWork ? null : 'It takes no delegated work.' }));

export const writesIn = (targets: ReadonlyArray<Pick<PolicyTarget, 'tags'>>): ReadonlySet<string> => new Set(targets.flatMap(({ tags }) => tags.filter((tag) => tag.startsWith('write:'))));

function checkReferences({ inputs, steps, output }: PlaybookDefinition, report: PlaybookReport): void {
  const given = new Set(inputs.map(({ name }) => name));
  const position = new Map(steps.map(({ id }, index) => [id, index]));
  const stepOf = (reference: string): string => reference.split('.')[0]!;
  const exists = (reference: string): boolean => {
    const [step, name, ...rest] = reference.split('.');
    return rest.length === 0 && steps.some(({ id, evidence }) => id === step && evidence.some((field) => field.name === name));
  };
  /** Whether `from` needs `to`, directly or through others. */
  const needs = (from: string, to: string, seen = new Set<string>()): boolean => {
    if (seen.has(from)) return false;
    seen.add(from);
    return (steps.find(({ id }) => id === from)?.uses ?? []).filter((reference) => reference.includes('.')).map(stepOf).some((other) => other === to || needs(other, to, seen));
  };
  steps.forEach((step, index) => {
    for (const reference of step.uses) {
      if (given.has(reference)) continue;
      const place = { step: step.id, field: 'uses', value: reference };
      if (!exists(reference)) report('error', 'unknown-reference', `${step.id} uses ${shown(reference)}. There is no input and no evidence with that name.`, place);
      else if (position.get(stepOf(reference))! < index) continue;
      else if (needs(stepOf(reference), step.id)) report('error', 'cycle', `${step.id} uses ${reference}, and ${stepOf(reference)} needs ${step.id} first. Neither could start.`, place);
      else report('error', 'future-reference', `${step.id} uses ${reference}, which does not exist before ${stepOf(reference)} is done. Put ${stepOf(reference)} first.`, place);
    }
  });
  for (const reference of output.evidence) {
    if (!exists(reference)) report('error', 'unknown-reference', `The output names ${shown(reference)}, which no step hands over.`, { step: null, field: 'output', value: reference });
  }
}

function checkStep(step: PlaybookStep, { targets, writes, policy }: PlaybookWorld, report: PlaybookReport): void {
  const { id, taskType, prefer } = step;
  const place = (field: string, tag?: string) => ({ step: id, field, ...(tag === undefined ? {} : { value: tag, tag }) });
  const every = policy.routes.find(({ task }) => task === EVERY_TASK);
  const route = taskType === null ? undefined : policy.routes.find(({ task }) => task === taskType);
  const wrong = blockersOf(policy.problems, taskType);
  if (wrong.length > 0) return report('error', 'policy-invalid', `The fleet policy has an error that stops ${id}. Correct the policy first.`, place('task_type'));

  const write = step.requires.find((tag) => tag.startsWith('write:'));
  if (write !== undefined) {
    // The owner is the only one, so the other tags are compared at the door of the owner.
    if (!writes.has(write)) report('error', 'unknown-capability', `${id} requires ${write}, and no agent owns the changes there. Choose an owner on the Agents page, under Capabilities.`, place('requires', write));
    if (prefer !== null) report('error', 'policy-conflict', `${id} makes a change at a vendor, which only the owner can do. Leave prefer out.`, place('prefer'));
    return;
  }

  /** What the file names, or the kind of work that brings it along. */
  const named = (tag?: string): string => (step.requires.length > 0 && (tag === undefined || step.requires.includes(tag)) ? 'requires' : 'task_type');
  const required = [...new Set([...step.requires, ...(route?.requires ?? [])])].sort();
  if (required.length === 0) return report('error', 'invalid-value', `${id} names no capability, and the fleet policy has no route for ${taskType}. Add requires, or the route.`, place('task_type'));
  const lacking = required.filter((tag) => !targets.some(({ tags }) => tags.includes(tag)));
  for (const tag of lacking) report('error', 'unknown-capability', `${id} requires ${tag}, and no agent has it.`, place(named(tag), tag));
  const has = ({ tags }: PlaybookTarget): boolean => required.every((tag) => tags.includes(tag));
  const forbidden = ({ id: target }: PlaybookTarget): boolean => [...(route?.forbid ?? []), ...(every?.forbid ?? [])].some((other) => sameAgent(other, target));
  const fitting = targets.filter(has);
  const open = fitting.filter(({ closed }) => closed === null);
  if (lacking.length === 0) {
    if (fitting.length === 0) report('error', 'no-agent', `${id} requires ${required.join(', ')}, and no single agent has all of them. Split the step.`, place(named()));
    else if (open.length === 0) report('error', 'no-grant', `Nobody with ${required.join(', ')} takes ${id} from you now. ${fitting.map(({ name, closed }) => `${name}: ${closed}`).join(' ')}`, place(named()));
    else if (open.every(forbidden)) report('error', 'policy-conflict', `The fleet policy forbids ${id} for everybody who has ${required.join(', ')}.`, place(named()));
  }
  if (prefer === null) return undefined;
  const preferred = targets.find(({ id: target }) => sameAgent(prefer, target));
  if (!preferred) report('error', 'unknown-agent', `${id} prefers ${shown(prefer)}, and there is no agent with that id.`, place('prefer'));
  else if (forbidden(preferred)) report('error', 'policy-conflict', `${id} prefers ${shown(prefer)}, which the fleet policy forbids for this work.`, place('prefer'));
  else if (lacking.length === 0 && !has(preferred)) report('error', 'no-agent', `${id} prefers ${shown(prefer)}, which lacks ${required.filter((tag) => !preferred.tags.includes(tag)).join(', ')}.`, place('prefer'));
  return undefined;
}

function check(definition: PlaybookDefinition, world: PlaybookWorld | null, report: PlaybookReport): void {
  checkReferences(definition, report);
  if (world !== null) for (const step of definition.steps) checkStep(step, world, report);
}

/** What is wrong with a version that somebody kept, such as the one of a run, as things are now. */
export function checkDefinition(definition: PlaybookDefinition, world: PlaybookWorld): PlaybookProblem[] {
  const problems: PlaybookProblem[] = [];
  check(definition, world, (severity, code, message, { step, tag = null }) => problems.push({ severity, code, message, file: null, line: null, column: null, playbook: definition.id, step, tag }));
  return problems;
}

/** Without a world only the files are checked. */
export function validatePlaybooks(sources: readonly PlaybookSource[], world: PlaybookWorld | null): PlaybookCheck {
  const problems: PlaybookProblem[] = [];
  const failed = new Set<ParsedPlaybook>();
  const parsed = sources.map((source) => parsePlaybook(source, problems));
  const error = (one: ParsedPlaybook): PlaybookReport => (severity, ...rest) => {
    if (severity === 'error') failed.add(one);
    one.report(severity, ...rest);
  };
  for (const one of parsed) {
    const same = parsed.filter((other) => other !== one && one.id !== null && other.id === one.id);
    if (same.length > 0) error(one)('error', 'duplicate-id', `${one.id} is also the id of ${same.map(({ origin }) => origin.file).join(', ')}. None of them runs until each has an id of its own.`, { step: null });
    if (one.definition) check(one.definition, world, error(one));
  }
  const playbooks = parsed
    .flatMap((one) => (one.definition ? [{ id: one.definition.id, origin: one.origin, definition: one.definition, valid: !failed.has(one), report: one.report }] : []))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const one of playbooks.filter(({ valid }) => valid)) {
    for (const kind of one.definition.match) {
      const others = playbooks.filter((other) => other !== one && other.valid && other.definition.match.includes(kind));
      if (others.length > 0) one.report('warning', 'shared-match', `${kind} also chooses ${others.map(({ id }) => id).join(', ')}, so whoever asks for it has to choose.`, { step: null, field: 'task_type', value: kind });
    }
  }
  return { playbooks: playbooks.map(({ id, origin, definition, valid }) => ({ id, origin, definition, valid })), problems };
}
