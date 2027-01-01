/**
 * Reads the text of one playbook (PAN-8214) into its one normal form, or says what is wrong and where. A pure function:
 * `playbooks-load.ts` reads the files, and `playbooks-validate.ts` compares the result with the agents and the policy.
 *
 * ```yaml
 * version: 1
 * id: mobile-feature
 * title: Build a screen for the phone app
 * match: [mobile-feature]             # the kinds of work that choose this playbook
 * inputs:
 *   ticket: { type: link, about: The ticket with the request. }
 * steps:                              # from the first to the last
 *   - id: design
 *     requires: [design]              # the agent has all of these tags
 *     task: Design the screen.
 *     uses: [ticket]                  # an input, or `step.evidence` of an earlier step; the agent gets nothing else
 *     evidence:                       # what the agent hands over, each with its type
 *       screens: link
 *   - id: check
 *     task_type: qa                   # a route of the fleet policy; its tags are added to `requires`
 *     requires: [mobile-qa]
 *     prefer: a2a/qa.example/phone    # only when the policy finds several equally good
 *     task: Try the screen on a phone.
 *     uses: [design.screens]
 *     evidence:
 *       verdict: { type: choice, options: [pass, fail] }
 *       blockers: number
 *     success: [{ evidence: verdict, is: pass }]
 *     stop: [{ evidence: blockers, at_least: 3, say: Too much is broken. }]
 *     escalate: [{ evidence: blockers, at_least: 1, say: Ship with a known fault? }]
 *     approval: true                  # the operator approves before this step starts
 * output:
 *   title: A tested screen
 *   evidence: [design.screens, check.verdict]
 * ```
 *
 * A file says what to do and never who may do it. A field that would give a right is refused by its name. What an agent hands
 * over is a value for a later step: it cannot become a capability, an agent, a kind of work or an approval. There are no
 * expressions, so text that looks like one is refused everywhere. An unknown field is an error, so a typing mistake never drops
 * a condition. No message repeats something that looks like a credential.
 *
 * Two files that mean the same have the same definition, whatever the order of their fields, and so the same digest.
 */
import { createHash } from 'node:crypto';

import type { PlaybookCondition, PlaybookDefinition, PlaybookField, PlaybookOrigin, PlaybookProblem, PlaybookProblemCode, PlaybookStep, PlaybookValue, PlaybookValueType } from '@overdeck/contracts';
import { isMap, isScalar, isSeq, LineCounter, type Node, type Pair, parseDocument } from 'yaml';

import { findSecretMatches, redactSensitiveText } from '../secret-redaction.js';
import { canonicalVendor } from './owner-vendors.js';
import { parseTags, TagError } from './tags-catalog.js';

export const PLAYBOOK_FORMAT = 1;
export const PLAYBOOK_FILE_MAX = 65_536;
export const STEPS_MAX = 20;
const LIST_MAX = 30;
const LINE_MAX = 200;
const TASK_MAX = 8_000;
const VALUE_TYPES: readonly PlaybookValueType[] = ['text', 'link', 'number', 'boolean', 'choice', 'file'];

export interface PlaybookSource {
  readonly origin: PlaybookOrigin;
  /** Null when it is there and cannot be read. */
  readonly text: string | null;
}

/** Which part of a step a problem is about, to find its line. */
export interface PlaybookPlace {
  readonly step: string | null;
  readonly field?: string;
  readonly value?: string;
  readonly tag?: string;
}

export type PlaybookReport = (severity: PlaybookProblem['severity'], code: PlaybookProblemCode, message: string, place: PlaybookPlace) => void;

export interface ParsedPlaybook {
  readonly origin: PlaybookOrigin;
  /** As soon as the file says it, also when the rest is wrong. */
  readonly id: string | null;
  /** Null when the file has an error. */
  readonly definition: PlaybookDefinition | null;
  /** Adds a problem with its place in the file. */
  readonly report: PlaybookReport;
}

const NAME = /^[a-z][a-z0-9_-]{0,47}$/;
/** The fields that somebody could think give a right. */
const RIGHTS = /^(permissions?|grants?|rights?|scopes?|roles?|credentials?|tokens?|secrets?|keys?|budgets?|approved(_by)?|approvers?|operator|sandbox|allow|sudo)$/i;
/** What a template, a shell or a script would run. */
const EXPRESSION = /\{\{|\{%|<%|\$\{|\$\(|#\{/;

export const shown = (value: unknown): string => `"${redactSensitiveText(String(value)).replace(/\s+/g, ' ').slice(0, 100)}"`;
const plainLine = (text: string): string => text.replace(/[\s\p{Cc}\u202a-\u202e\u2066-\u2069]+/gu, ' ').trim();
/** With its lines, and without what can move the text of a terminal. */
const plainText = (text: string): string => text.replace(/\r\n?/g, '\n').replace(/[^\P{Cc}\n\t]|[\u202a-\u202e\u2066-\u2069]/gu, '').trim();
const isWriteTag = (raw: string): boolean => /^\s*write\s*:/i.test(raw);

export const isLink = (value: unknown): value is string => typeof value === 'string' && value.length <= 2_000 && /^https?:\/\/\S+$/i.test(value) && URL.canParse(value) && new URL(value).username === '' && new URL(value).password === '';

/** Whether a value can be one of this type. A `file` is the name of one that came with the report. */
export function fitsType({ type, options }: Pick<PlaybookField, 'type' | 'options'>, value: unknown): value is PlaybookValue {
  switch (type) {
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'boolean': return typeof value === 'boolean';
    case 'link': return isLink(value);
    case 'choice': return typeof value === 'string' && options.includes(value);
    default: return typeof value === 'string' && value.trim() !== '';
  }
}

/** The same for two files that mean the same. */
export const playbookDigest = (definition: PlaybookDefinition): string => createHash('sha256').update(JSON.stringify(definition)).digest('hex');

interface Entry { readonly name: string; readonly key: Node; readonly value: unknown }

export function parsePlaybook({ origin, text }: PlaybookSource, problems: PlaybookProblem[]): ParsedPlaybook {
  const { file } = origin;
  const lines = new LineCounter();
  const places = new Map<string, Node>();
  let id: string | null = null;
  let failed = false;

  const at = (severity: PlaybookProblem['severity'], code: PlaybookProblemCode, message: string, node: Node | number, step: string | null, tag: string | null = null): void => {
    const { line, col } = lines.linePos(typeof node === 'number' ? node : node.range?.[0] ?? 0);
    if (severity === 'error') failed = true;
    problems.push({ severity, code, message, file, line: Math.max(1, line), column: Math.max(1, col), playbook: id, step, tag });
  };
  const wrong = (code: PlaybookProblemCode, message: string, node: Node | number, step: string | null = null): null => {
    at('error', code, message, node, step);
    return null;
  };
  const keyOf = ({ step, field = '', value = '' }: PlaybookPlace): string => JSON.stringify([step, field, value]);
  const remember = (place: PlaybookPlace, node: Node): void => { if (!places.has(keyOf(place))) places.set(keyOf(place), node); };
  const report: PlaybookReport = (severity, code, message, place) =>
    at(severity, code, message, places.get(keyOf(place)) ?? places.get(keyOf({ ...place, value: '' })) ?? places.get(keyOf({ step: place.step })) ?? 0, place.step, place.tag ?? null);
  const done = (definition: PlaybookDefinition | null): ParsedPlaybook => ({ origin, id, definition: failed ? null : definition, report });

  if (text === null) return done(wrong('unreadable', 'The file cannot be read.', 0));
  if (text.length > PLAYBOOK_FILE_MAX) return done(wrong('invalid-value', `The file is longer than ${PLAYBOOK_FILE_MAX} characters.`, 0));
  const document = parseDocument(text, { lineCounter: lines, prettyErrors: false });
  // A warning is a tag such as `!!js/function`, which nothing here runs.
  for (const error of [...document.errors, ...document.warnings]) wrong('syntax', error.code === 'DUPLICATE_KEY' ? 'This name is there twice. Keep one.' : `This is not valid here (${error.code}).`, error.pos[0]);
  const root = document.contents;
  if (failed) return done(null);
  if (!isMap(root)) return done(wrong('invalid-value', `The file must start with version: ${PLAYBOOK_FORMAT}.`, 0));

  const fieldsOf = (node: unknown, known: readonly string[] | null, where: Node, step: string | null): Entry[] => {
    if (!isMap(node)) {
      wrong('invalid-value', known ? `This must have the fields ${known.join(', ')}.` : 'This must be a list of names with a value.', where, step);
      return [];
    }
    return (node.items as Pair[]).flatMap(({ key, value }): Entry[] => {
      const name = isScalar(key) && typeof key.value === 'string' ? key.value : null;
      const keyNode = (key as Node | null) ?? where;
      if (name !== null && (known === null || known.includes(name))) return [{ name, key: keyNode, value }];
      if (known !== null && name !== null && RIGHTS.test(name)) wrong('grants-access', `A playbook cannot give a right, so ${name} has no place here. What an agent may do comes from its own access, the fleet policy and the operator.`, keyNode, step);
      else wrong('unknown-field', `${name === null ? 'This name' : shown(name)} is not known here${known ? `. Use ${known.join(', ')}` : ''}.`, keyNode, step);
      return [];
    });
  };
  const byName = (entries: readonly Entry[]): ReadonlyMap<string, Entry> => new Map(entries.map((entry) => [entry.name, entry]));
  /** Every text of the file comes through here. */
  const stringOf = (node: unknown, where: Node, step: string | null, max = LINE_MAX): string | null => {
    if (!isScalar(node) || typeof node.value !== 'string') return wrong('invalid-value', 'This must be text.', (node as Node | null) ?? where, step);
    const value = max > LINE_MAX ? plainText(node.value) : plainLine(node.value);
    if (EXPRESSION.test(value)) return wrong('expression', 'This looks like an expression. A playbook runs none. Name what a step needs in uses.', node, step);
    if (findSecretMatches(value).length > 0) return wrong('credential', 'This looks like a credential. Every agent of the step would read it.', node, step);
    if (value === '' || value.length > max) return wrong('invalid-value', `This must be text of at most ${max} characters.`, node, step);
    return value;
  };
  const optionalLine = (entry: Entry | undefined, step: string | null): string | null => (entry ? stringOf(entry.value, entry.key, step) : null);
  const listOf = <T>(entry: Entry | undefined, step: string | null, read: (item: unknown, node: Node) => T | null, max = LIST_MAX): T[] => {
    if (!entry) return [];
    if (!isSeq(entry.value) || entry.value.items.length > max) {
      wrong('invalid-value', `${entry.name} must be a list of at most ${max} entries.`, entry.key, step);
      return [];
    }
    return entry.value.items.flatMap((item): T[] => {
      const value = read(item, (item as Node | null) ?? entry.key);
      return value === null ? [] : [value];
    });
  };
  const flagOf = (entry: Entry | undefined, step: string | null): boolean => {
    if (!entry) return false;
    if (isScalar(entry.value) && typeof entry.value.value === 'boolean') return entry.value.value;
    if (entry.name === 'approval') wrong('untrusted-grant', 'approval is true or false. Only the operator approves, and no result or input can do it.', entry.key, step);
    else wrong('invalid-value', `${entry.name} must be true or false.`, entry.key, step);
    return false;
  };
  const nameIn = (entry: Entry, taken: ReadonlySet<string>, what: string, step: string | null): string | null => {
    if (!NAME.test(entry.name)) return wrong(findSecretMatches(entry.name).length > 0 ? 'credential' : 'invalid-value', `${shown(entry.name)} is no name for ${what}. Use small letters, digits, - and _, for example build_log.`, entry.key, step);
    return taken.has(entry.name) ? wrong('duplicate-id', `${entry.name} is there twice. Keep one.`, entry.key, step) : entry.name;
  };
  const valuesOf = (entry: Entry | undefined, types: readonly PlaybookValueType[], what: string, step: string | null): PlaybookField[] => {
    const fields: PlaybookField[] = [];
    const entries = entry ? fieldsOf(entry.value, null, entry.key, step) : [];
    if (entries.length > LIST_MAX) wrong('invalid-value', `There can be at most ${LIST_MAX}.`, entry!.key, step);
    for (const item of entries) {
      const name = nameIn(item, new Set(fields.map((field) => field.name)), what, step);
      if (name === null) continue;
      const long = isMap(item.value) ? byName(fieldsOf(item.value, ['type', 'options', 'optional', 'about'], item.key, step)) : null;
      const typeNode = long ? long.get('type')?.value : item.value;
      const type = isScalar(typeNode) ? types.find((known) => known === typeNode.value) : undefined;
      if (!type) {
        wrong('invalid-value', `The type of ${name} must be one of ${types.join(', ')}.`, item.key, step);
        continue;
      }
      const options = listOf(long?.get('options'), step, (option, node) => stringOf(option, node, step));
      if ((type === 'choice') !== (options.length > 0)) wrong('invalid-value', type === 'choice' ? `${name} needs options: what it can be.` : `Only a choice has options, and ${name} is ${type}.`, item.key, step);
      fields.push({ name, type, options: [...new Set(options)], optional: flagOf(long?.get('optional'), step), about: optionalLine(long?.get('about'), step) });
    }
    return fields.sort((a, b) => (a.name < b.name ? -1 : 1));
  };
  const tagOf = (item: unknown, node: Node, field: string, step: string | null): string | null => {
    const raw = stringOf(item, node, step);
    if (raw === null) return null;
    try {
      const vendor = isWriteTag(raw) ? canonicalVendor(raw.slice(raw.indexOf(':') + 1)) : null;
      if (isWriteTag(raw) && vendor === null) return wrong('invalid-value', `${shown(raw)} names no vendor. Use for example write:github.`, node, step);
      const tag = vendor === null ? parseTags([raw])[0]! : `write:${vendor}`;
      remember({ step, field, value: tag }, node);
      return tag;
    } catch (error) {
      if (!(error instanceof TagError)) throw error;
      return wrong('invalid-value', `${shown(raw)} cannot be used. ${error.message}`, node, step);
    }
  };
  const tagsOf = (entry: Entry | undefined, step: string | null): string[] => [...new Set(listOf(entry, step, (item, node) => tagOf(item, node, entry!.name, step)))].sort();
  /** A kind of work, such as `review`. */
  const kindOf = (item: unknown, node: Node, step: string | null): string | null => {
    const kind = tagOf(item, node, 'task_type', step);
    return kind !== null && isWriteTag(kind) ? wrong('invalid-value', `${kind} is a capability and no kind of work.`, node, step) : kind;
  };
  const conditionsOf = (entry: Entry | undefined, evidence: readonly PlaybookField[], step: string): PlaybookCondition[] => listOf(entry, step, (item, node): PlaybookCondition | null => {
    const fields = byName(fieldsOf(item, ['evidence', 'is', 'one_of', 'at_least', 'at_most', 'say'], node, step));
    const name = optionalLine(fields.get('evidence'), step);
    const field = evidence.find((other) => other.name === name);
    if (!field) return wrong('unknown-reference', `A condition of ${step} must name evidence of this step${name === null ? '' : `, and ${shown(name)} is none`}.`, node, step);
    const is = fields.get('is');
    const values = [...(is ? [is.value] : []), ...listOf(fields.get('one_of'), step, (value) => value)].map((value) => (isScalar(value) ? value.value : null));
    const limit = (key: 'at_least' | 'at_most'): number | null => {
      const value = fields.get(key)?.value;
      if (value === undefined) return null;
      if (field.type !== 'number' || !isScalar(value) || !fitsType(field, value.value)) return wrong('invalid-value', `${key} needs a number, and ${field.name} must be one.`, node, step);
      return value.value as number;
    };
    const atLeast = limit('at_least');
    const atMost = limit('at_most');
    const hasLimit = fields.has('at_least') || fields.has('at_most');
    if (hasLimit === values.length > 0 || (is && fields.has('one_of'))) return wrong('invalid-value', `A condition has is, one_of, or limits with at_least and at_most.`, node, step);
    const unfit = values.find((value) => !fitsType(field, value));
    if (unfit !== undefined) return wrong('invalid-value', `${field.name} can never be ${shown(unfit)}: it is ${field.type === 'choice' ? `one of ${field.options.join(', ')}` : `a ${field.type}`}.`, node, step);
    return { evidence: field.name, oneOf: hasLimit ? null : values as PlaybookValue[], atLeast, atMost, say: optionalLine(fields.get('say'), step) };
  });

  const top = byName(fieldsOf(root, ['version', 'id', 'title', 'match', 'inputs', 'steps', 'output'], root, null));
  const idField = top.get('id');
  if (isScalar(idField?.value) && typeof idField.value.value === 'string' && NAME.test(idField.value.value) && findSecretMatches(idField.value.value).length === 0) id = idField.value.value;
  else wrong('invalid-value', 'A playbook needs an id of small letters, digits, - and _, for example mobile-feature. It stays the same when the title changes.', idField?.key ?? root);
  if (idField) remember({ step: null }, idField.key);
  const version = top.get('version');
  if (!isScalar(version?.value) || version.value.value !== PLAYBOOK_FORMAT) wrong('invalid-value', `The version of the format must be ${PLAYBOOK_FORMAT}: version: ${PLAYBOOK_FORMAT}`, version?.key ?? root);
  const title = top.has('title') ? optionalLine(top.get('title'), null) : wrong('invalid-value', 'A playbook needs a title.', idField?.key ?? root);
  const match = [...new Set(listOf(top.get('match'), null, (item, node) => kindOf(item, node, null)))].sort();
  const inputs = valuesOf(top.get('inputs'), VALUE_TYPES.filter((type) => type !== 'file'), 'an input', null);

  const steps: PlaybookStep[] = [];
  /** What names an agent or its rights, compared below with the results of all steps. */
  const fixed: Array<{ raw: string; field: string; step: string; node: Node }> = [];
  const stepNodes = top.get('steps');
  if (!isSeq(stepNodes?.value) || stepNodes.value.items.length === 0 || stepNodes.value.items.length > STEPS_MAX) wrong('invalid-value', `A playbook needs steps: a list of 1 to ${STEPS_MAX}.`, stepNodes?.key ?? root);
  for (const item of isSeq(stepNodes?.value) ? stepNodes.value.items.slice(0, STEPS_MAX) : []) {
    const node = (item as Node | null) ?? stepNodes!.key;
    const called = isMap(item) ? item.get('id') : null;
    const fields = byName(fieldsOf(item, ['id', 'task_type', 'requires', 'prefer', 'task', 'uses', 'evidence', 'success', 'stop', 'escalate', 'approval'], node, typeof called === 'string' && NAME.test(called) ? called : null));
    const nameNode = fields.get('id');
    const raw = isScalar(nameNode?.value) ? nameNode.value.value : null;
    const step = typeof raw === 'string' ? nameIn({ name: raw, key: nameNode!.value as Node, value: null }, new Set(steps.map((other) => other.id)), 'a step', null) : wrong('invalid-value', 'A step needs an id.', node);
    if (step === null) continue;
    remember({ step }, node);
    for (const [field, entry] of fields) remember({ step, field }, entry.key);

    for (const field of ['requires', 'prefer', 'task_type'] as const) {
      const value = fields.get(field)?.value;
      for (const entry of isSeq(value) ? value.items : [value]) if (isScalar(entry) && typeof entry.value === 'string') fixed.push({ raw: entry.value.trim(), field, step, node: entry });
    }
    const requires = tagsOf(fields.get('requires'), step);
    const writes = requires.filter(isWriteTag);
    if (writes.length > 1) wrong('invalid-value', 'A step changes things at one vendor. Every vendor has an owner of its own, so make a step for each.', fields.get('requires')!.key, step);
    const kind = fields.has('task_type') ? kindOf(fields.get('task_type')!.value, fields.get('task_type')!.key, step) : null;
    if (requires.length === 0 && kind === null && !fields.has('requires') && !fields.has('task_type')) wrong('invalid-value', `The step ${step} must say who can do it: requires with a capability, or task_type with a route of the fleet policy.`, node, step);
    const prefer = optionalLine(fields.get('prefer'), step);
    if (prefer !== null && /\s/.test(prefer)) wrong('invalid-value', 'prefer is the id of one agent. Copy it from the Agents page, under Capabilities.', fields.get('prefer')!.key, step);
    const task = fields.has('task') ? stringOf(fields.get('task')!.value, fields.get('task')!.key, step, TASK_MAX) : wrong('invalid-value', `The step ${step} needs a task.`, node, step);
    const uses = listOf(fields.get('uses'), step, (entry, entryNode) => {
      const reference = stringOf(entry, entryNode, step);
      if (reference !== null) remember({ step, field: 'uses', value: reference }, entryNode);
      return reference;
    });
    const evidence = valuesOf(fields.get('evidence'), VALUE_TYPES, 'evidence', step);
    if (evidence.every(({ optional }) => optional) && !failed) wrong('invalid-value', `The step ${step} must ask for evidence that is not optional. Without it nobody can see that the step is done.`, node, step);
    const approval = flagOf(fields.get('approval'), step);
    if (writes.length > 0 && fields.has('approval') && !approval) wrong('policy-conflict', `The step ${step} changes something at a vendor, so the operator always approves it. Leave approval out.`, fields.get('approval')!.key, step);
    steps.push({
      id: step, taskType: kind, requires, prefer, task: task ?? '', uses: [...new Set(uses)].sort(), evidence,
      success: conditionsOf(fields.get('success'), evidence, step), stop: conditionsOf(fields.get('stop'), evidence, step), escalate: conditionsOf(fields.get('escalate'), evidence, step),
      approval: approval || writes.length > 0,
    });
  }

  const results = new Set(steps.flatMap(({ id: step, evidence }) => evidence.map(({ name }) => `${step}.${name}`)));
  for (const { raw, field, step, node } of fixed) {
    if (results.has(raw)) wrong('untrusted-grant', `${field} of ${step} cannot come from ${raw}. What an agent hands over decides no capability, no agent and no kind of work.`, node, step);
  }

  const output = top.get('output');
  const outputFields = byName(output ? fieldsOf(output.value, ['title', 'evidence'], output.key, null) : []);
  if (!output) wrong('invalid-value', 'A playbook needs an output: a title, and the evidence that its summary has.', idField?.key ?? root);
  const outputTitle = output ? optionalLine(outputFields.get('title'), null) ?? title : null;
  const outputEvidence = listOf(outputFields.get('evidence'), null, (entry, node) => {
    const reference = stringOf(entry, node, null);
    if (reference !== null) remember({ step: null, field: 'output', value: reference }, node);
    return reference;
  });
  if (output && outputEvidence.length === 0) wrong('invalid-value', 'The output must name evidence of a step, such as check.verdict.', output.key);

  return done({ id: id ?? '', title: title ?? '', match, inputs, steps, output: { title: outputTitle ?? '', evidence: [...new Set(outputEvidence)] } });
}
