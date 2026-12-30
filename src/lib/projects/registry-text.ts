/**
 * Edits the text of `projects.yaml` instead of writing it again from its values, so comments and
 * layout survive (PAN-8059). Deleting a project through a YAML document would also delete the comment
 * above the next project, because the parser attaches it to the project before. This module therefore
 * uses the parser only to find offsets, changes whole lines, and parses the result again.
 */
import { isDeepStrictEqual } from 'node:util';
import { isCollection, isMap, isScalar, parse, parseDocument, stringify, type Pair, type YAMLMap } from 'yaml';

type Values = Record<string, unknown>;

/** Bounds the work when an edited anchor keeps changing other values. */
const MAX_EDITS = 200;

const isValues = (value: unknown): value is Values =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isBlockMap = (node: unknown): node is YAMLMap => isMap(node) && !node.flow && node.items.length > 0;

const isCommentLine = (line: string): boolean => line.trimStart().startsWith('#');

const indentOf = (line: string): number => line.length - line.trimStart().length;

/** Offset after the line that contains `offset`, its line break included. */
function lineEnd(content: string, offset: number): number {
  const newline = content.indexOf('\n', offset);
  return newline === -1 ? content.length : newline + 1;
}

function rangeOf(node: unknown): [number, number] {
  const range = (node as { range?: [number, number, number] | null } | null)?.range;
  if (!range) throw new Error('A value has no position in the text');
  return [range[0], range[1]];
}

/** Offset after the last content of a value. The range of a block collection also covers comments below it. */
function contentEnd(node: unknown): number {
  if (isCollection(node) && !node.flow && node.items.length > 0) {
    const last = node.items[node.items.length - 1];
    if (!isMap(node)) return contentEnd(last);
    const pair = last as Pair;
    return contentEnd(pair.value ?? pair.key);
  }
  return rangeOf(node)[1];
}

interface Entry {
  name: string;
  value: unknown;
  indent: string;
  /** Start of the key's line. */
  start: number;
  /** Offset after the last content line. */
  end: number;
  /** Offset after the colon. */
  colon: number;
}

function entryOf(content: string, pair: Pair): Entry {
  const [keyStart, keyEnd] = rangeOf(pair.key);
  const start = content.lastIndexOf('\n', keyStart - 1) + 1;
  const indent = content.slice(start, keyStart);
  const colon = /^[ \t]*:/.exec(content.slice(keyEnd));
  if (!isScalar(pair.key) || !/^ *$/.test(indent) || !colon) throw new Error('A key does not start its line');
  const valueEnd = contentEnd(pair.value ?? pair.key);
  // The range of a block scalar ends after its line break.
  const last = content[valueEnd - 1] === '\n' ? valueEnd - 1 : valueEnd;
  return {
    name: pair.key.value === null ? '' : String(pair.key.value),
    value: pair.value,
    indent,
    start,
    end: lineEnd(content, last),
    colon: keyEnd + colon[0].length,
  };
}

function render(name: string, value: unknown, indent: string): string {
  // Without aliases: a generated anchor could replace one that the file already uses.
  return stringify({ [name]: value }, { indent: 2, aliasDuplicateObjects: false })
    .split('\n').map(line => (line ? indent + line : line)).join('\n');
}

/** The comment at the end of the key's own line, with the space before it. */
function keyLineComment(content: string, entry: Entry): string {
  const end = lineEnd(content, entry.colon);
  const [valueStart, valueEnd] = rangeOf(entry.value);
  const valueOnKeyLine = valueEnd > valueStart && valueStart < end;
  if (valueOnKeyLine && valueEnd > end) return '';
  const rest = content.slice(valueOnKeyLine ? valueEnd : entry.colon, end).trimEnd();
  return /^[ \t]+#/.test(rest) ? rest : '';
}

/** Writes a key again, in place of its lines up to the last content line. */
function rewrite(content: string, entry: Entry, value: unknown): string {
  const [first, ...others] = render(entry.name, value, entry.indent).split('\n');
  const single = others.length === 1;
  const comment = single || first.endsWith(':') ? keyLineComment(content, entry) : '';
  return content.slice(0, entry.start) + [first + comment, ...others].join('\n') + content.slice(entry.end);
}

/** The text of a scalar that fits on the line of its key, or null. */
function singleLineScalar(value: unknown): string | null {
  if (typeof value === 'object' && value !== null) return null;
  const text = stringify({ k: value }, { lineWidth: 0 }).trimEnd().slice('k: '.length);
  return text.includes('\n') ? null : text;
}

/** Offset after the comment lines below a removed key that are indented deeper than it. */
function endWithDeeperComments(content: string, entry: Entry): number {
  let end = entry.end;
  while (end < content.length) {
    const next = lineEnd(content, end);
    const line = content.slice(end, next);
    if (!isCommentLine(line) || indentOf(line) <= entry.indent.length) break;
    end = next;
  }
  return end;
}

/** Offset after the last line of the `projects` block, with its indented comment lines. */
function endOfProjects(content: string, projects: Entry): number {
  let end = projects.end;
  for (let offset = end; offset < content.length;) {
    const next = lineEnd(content, offset);
    const line = content.slice(offset, next);
    if (line.trim() !== '') {
      if (!isCommentLine(line) || indentOf(line) <= projects.indent.length) break;
      end = next;
    }
    offset = next;
  }
  return end;
}

function insert(content: string, at: number, text: string, emptyLine: boolean): string {
  const before = content.slice(0, at);
  const lineBreak = before === '' || before.endsWith('\n') ? '' : '\n';
  return before + lineBreak + (emptyLine ? '\n' : '') + text + content.slice(at);
}

/** Makes the first edit that brings a block map closer to `target`; null when its values are equal. */
function editMap(content: string, map: YAMLMap, current: Values, target: Values, parent: Entry | null): string | null {
  const entries = map.items.map(pair => entryOf(content, pair));

  for (const entry of entries) {
    if (!Object.hasOwn(target, entry.name)) {
      const rest = content.slice(endWithDeeperComments(content, entry));
      if (entries.length > 1) return content.slice(0, entry.start) + rest;
      if (!parent) throw new Error('The file would have no key left');
      return `${content.slice(0, parent.colon)} {}${content.slice(parent.colon, entry.start)}${rest}`;
    }

    const from = current[entry.name];
    const to = target[entry.name];
    if (isDeepStrictEqual(from, to)) continue;

    if (isBlockMap(entry.value) && isValues(from) && isValues(to)) {
      const names = Object.keys(to);
      if (names.length === 0 || names.some(name => Object.hasOwn(from, name))) {
        return editMap(content, entry.value, from, to, entry);
      }
    }

    const [valueStart, valueEnd] = isScalar(entry.value) ? rangeOf(entry.value) : [0, 0];
    const text = singleLineScalar(to);
    if (text !== null && valueEnd > valueStart && !content.slice(valueStart, valueEnd).includes('\n')) {
      return content.slice(0, valueStart) + text + content.slice(valueEnd);
    }
    return rewrite(content, entry, to);
  }

  const added = Object.keys(target).find(name => !Object.hasOwn(current, name));
  if (added === undefined) return null;
  const last = entries[entries.length - 1];
  const text = render(added, target[added], last.indent);
  if (parent?.name !== 'projects' || parent.indent !== '') return insert(content, last.end, text, false);
  const end = endOfProjects(content, parent);
  return insert(content, end, text, end > parent.end);
}

/** The text of projects.yaml after a change, with every line that did not change left as it is. */
export function editProjectsYaml(content: string, next: unknown): { content: string; keptLayout: boolean } {
  const rewritten = stringify(next, { indent: 2 });
  const target: unknown = parse(rewritten);
  try {
    let text = content;
    for (let edits = 0; edits <= MAX_EDITS; edits += 1) {
      const doc = parseDocument(text);
      if (doc.errors.length > 0) break;
      const current: unknown = doc.toJS();
      if (isDeepStrictEqual(current, target)) return { content: text, keptLayout: true };
      if (!isBlockMap(doc.contents) || !isValues(current) || !isValues(target)) break;
      const edited = editMap(text, doc.contents, current, target, null);
      if (edited === null || edited === text) break;
      text = edited;
    }
  } catch {
    // The text has a form that this module cannot edit, or an edit removed an anchor in use.
  }
  return { content: rewritten, keptLayout: false };
}
