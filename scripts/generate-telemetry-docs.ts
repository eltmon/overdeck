/**
 * Writes the generated part of docs/TELEMETRY.md (PAN-7239): the table of
 * allowed values, and one list per long value set or property set, one entry
 * per line and sorted, so two pull requests that each add a value usually merge.
 *
 * Usage: npx tsx scripts/generate-telemetry-docs.ts
 * tests/unit/telemetry-docs.test.ts fails when the file does not match the contract.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { TELEMETRY_EVENT_CATALOG, TELEMETRY_PROPERTY_DOMAINS } from '../packages/contracts/src/telemetry.js';

/** A set with more entries than this gets a list with one entry per line. */
const MAX_INLINE_ENTRIES = 20;

const START = '<!-- telemetry-lists:start - written by scripts/generate-telemetry-docs.ts, do not edit by hand -->';
const END = '<!-- telemetry-lists:end -->';

type Domains = Readonly<Record<string, readonly (string | boolean)[]>>;
type Catalog = Readonly<Record<string, Readonly<Record<string, string>>>>;

/** Code-unit order, with `other` last. */
function sortedEntries(values: readonly string[]): string[] {
  const rest = values.filter((value) => value !== 'other').sort();
  return rest.length === values.length ? rest : [...rest, 'other'];
}

function list(name: string, kind: 'values' | 'properties', entries: readonly string[]): string {
  return [`#### \`${name}\` ${kind}`, '', ...sortedEntries(entries).map((entry) => `- \`${entry}\``), ''].join('\n');
}

function renderTelemetryLists(domains: Domains, catalog: Catalog): string {
  const rows: string[] = [];
  const lists: string[] = [];
  for (const [name, raw] of Object.entries(domains)) {
    const values = raw.map(String);
    if (values.length > MAX_INLINE_ENTRIES) {
      rows.push(`| \`${name}\` | one per line: [\`${name}\` values](#${name}-values) |`);
      lists.push(list(name, 'values', values));
    } else {
      rows.push(`| \`${name}\` | ${values.map((value) => `\`${value}\``).join(', ')} |`);
    }
  }
  for (const [event, properties] of Object.entries(catalog)) {
    const entries = Object.entries(properties).map(([property, domain]) => `${property}=${domain}`);
    if (entries.length > MAX_INLINE_ENTRIES) lists.push(list(event, 'properties', entries));
  }
  return [START, '', '| Domain | Allowed values |', '| --- | --- |', ...rows, '', ...lists, END].join('\n');
}

/** `markdown` with everything from the start marker to the end marker replaced. */
export function withTelemetryLists(
  markdown: string,
  domains: Domains = TELEMETRY_PROPERTY_DOMAINS,
  catalog: Catalog = TELEMETRY_EVENT_CATALOG,
): string {
  const start = markdown.indexOf(START);
  const end = markdown.indexOf(END);
  if (start === -1 || end < start) throw new Error('docs/TELEMETRY.md: the telemetry-lists markers are missing or out of order');
  return markdown.slice(0, start) + renderTelemetryLists(domains, catalog) + markdown.slice(end + END.length);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const path = join(import.meta.dirname, '../docs/TELEMETRY.md');
  writeFileSync(path, withTelemetryLists(readFileSync(path, 'utf8')));
  console.log('Wrote docs/TELEMETRY.md');
}
