import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  TELEMETRY_EVENT_CATALOG,
  TELEMETRY_EVENT_NAMES,
  TELEMETRY_PROPERTY_DOMAINS,
} from '@overdeck/contracts';
import { withTelemetryLists } from '../../scripts/generate-telemetry-docs.js';

const repoRoot = join(import.meta.dirname, '..', '..');
const telemetryDocPath = join(repoRoot, 'docs', 'TELEMETRY.md');

/** Event name to its `property=domain` entries, in the order the file shows them. */
type Catalog = Record<string, string[]>;
type Domains = Record<string, string[]>;
interface DocsNavigation {
  navigation?: {
    tabs?: Array<{
      groups?: Array<{ pages?: unknown[] }>;
    }>;
  };
}

/** A set with more entries than this has its own list, one entry per line and sorted. */
const LONG = 20;

/** Computed here, not with the generator's sort, so a generator bug cannot hide a missing entry. */
function expectedOrder(entries: string[]): string[] {
  if (entries.length <= LONG) return entries;
  return [...entries].sort((a, b) => Number(a === 'other') - Number(b === 'other') || (a < b ? -1 : a > b ? 1 : 0));
}

function addOnce(target: Record<string, string[]>, name: string, entries: string[]): void {
  if (name in target) throw new Error(`docs/TELEMETRY.md documents ${name} twice`);
  target[name] = entries;
}

/** The lists under `#### \`name\` values` or `#### \`name\` properties` headings, one entry per line. */
function documentedLists(markdown: string, kind: 'values' | 'properties'): Record<string, string[]> {
  const lists: Record<string, string[]> = {};
  for (const match of markdown.matchAll(/^#### `([a-z_]+)` (values|properties)\n\n((?:- `[^`]+`\n)+)/gm)) {
    if (match[2] === kind) addOnce(lists, match[1]!, [...match[3]!.matchAll(/`([^`]+)`/g)].map((entry) => entry[1]!));
  }
  return lists;
}

function documentedCatalog(markdown: string): Catalog {
  const catalog: Catalog = documentedLists(markdown, 'properties');
  for (const match of markdown.matchAll(/^\| `([a-z_]+)` \| `([^`]*=[^`]*)` \|/gm)) {
    addOnce(catalog, match[1]!, match[2]!.split('; '));
  }
  return catalog;
}

/**
 * The rows of the hand-written event table as [event, Properties cell], whatever
 * the cell holds: a long event's cell is only a link, so no other check reads its
 * row. `$pageview` does not match.
 */
function documentedEventRows(markdown: string): Array<[string, string]> {
  const table = /^\| Event \| Properties \| Meaning \|\n(?:\|.*\n)+/m.exec(markdown)?.[0] ?? '';
  return [...table.matchAll(/^\| `([a-z_]+)` \| ([^|]*) \|/gm)].map((match) => [match[1]!, match[2]!]);
}

function documentedDomains(markdown: string): Domains {
  const domains: Domains = documentedLists(markdown, 'values');
  for (const match of markdown.matchAll(/^\| `([a-z_]+)` \| ((?:`[^`]+`(?:, )?)+) \|$/gm)) {
    addOnce(domains, match[1]!, [...match[2]!.matchAll(/`([^`]+)`/g)].map((value) => value[1]!));
  }
  return domains;
}

function runtimeCatalog(): Catalog {
  return Object.fromEntries(
    Object.entries(TELEMETRY_EVENT_CATALOG).map(([event, properties]) => [
      event,
      expectedOrder(Object.entries(properties).map(([property, domain]) => `${property}=${domain}`)),
    ]),
  );
}

function runtimeDomains(): Domains {
  return Object.fromEntries(
    Object.entries(TELEMETRY_PROPERTY_DOMAINS).map(([domain, values]) => [
      domain,
      expectedOrder(values.map(String)),
    ]),
  );
}

function catalogDrift(markdown: string): {
  events: Catalog;
  domains: Domains;
} {
  return {
    events: documentedCatalog(markdown),
    domains: documentedDomains(markdown),
  };
}

describe('telemetry documentation', () => {
  const markdown = readFileSync(telemetryDocPath, 'utf8');

  it('keeps every event, property, and allowed value domain in exact contract sync', () => {
    expect(catalogDrift(markdown)).toEqual({
      events: runtimeCatalog(),
      domains: runtimeDomains(),
    });
    expect(Object.keys(documentedCatalog(markdown))).toHaveLength(TELEMETRY_EVENT_NAMES.length);
  });

  it('detects a contract event removed from the documentation', () => {
    const withoutServerBoot = markdown.replace(/^\| `server_boot` \|.*\n/m, '');

    expect(documentedCatalog(withoutServerBoot)).not.toEqual(runtimeCatalog());
    expect(documentedCatalog(withoutServerBoot)).not.toHaveProperty('server_boot');
  });

  it('detects property drift while the event name remains unchanged', () => {
    const changedProperty = markdown.replace(
      '`mode=project_mode` | The project wizard',
      '`source=project_mode` | The project wizard',
    );

    expect(documentedCatalog(changedProperty)).toHaveProperty('project_created');
    expect(documentedCatalog(changedProperty)).not.toEqual(runtimeCatalog());
  });

  it('detects allowed-value drift while properties and events remain unchanged', () => {
    const changedDomain = markdown.replace(
      '| `project_mode` | `clone`, `existing`, `new` |',
      '| `project_mode` | `clone`, `existing`, `new`, `imported` |',
    );
    // The mutation must actually apply, or this test passes vacuously when the
    // real row is edited (PAN-3836 added `clone` and silently broke it).
    expect(changedDomain).not.toEqual(markdown);

    expect(documentedCatalog(changedDomain)).toEqual(runtimeCatalog());
    expect(documentedDomains(changedDomain)).not.toEqual(runtimeDomains());
  });

  const rowEvents = (doc: string) => documentedEventRows(doc).map(([event]) => event).sort();

  it('has exactly one row in the event table for each event', () => {
    expect(rowEvents(markdown)).toEqual([...TELEMETRY_EVENT_NAMES].sort());
  });

  it('links the row of an event with more than 20 properties to its list', () => {
    const long = documentedEventRows(markdown).filter(([event]) => (runtimeCatalog()[event]?.length ?? 0) > LONG);
    expect(long).not.toHaveLength(0);
    for (const [event, cell] of long) expect(cell).toContain(`](#${event}-properties)`);
  });

  it('detects a long event row that is deleted or repeated', () => {
    const row = /^\| `github_quota_sample` \|.*\n/m;
    const deleted = markdown.replace(row, '');
    const repeated = markdown.replace(row, '$&$&');
    expect(deleted).not.toEqual(markdown);
    expect(repeated).not.toEqual(markdown);

    expect(rowEvents(deleted)).not.toEqual([...TELEMETRY_EVENT_NAMES].sort());
    expect(rowEvents(repeated)).not.toEqual([...TELEMETRY_EVENT_NAMES].sort());
  });

  it('gives every set with more than 20 entries its own list, and no other set', () => {
    const long = (sets: Record<string, string[]>) => Object.keys(sets).filter((name) => sets[name]!.length > LONG).sort();
    expect(Object.keys(documentedLists(markdown, 'values')).sort()).toEqual(long(runtimeDomains()));
    expect(Object.keys(documentedLists(markdown, 'properties')).sort()).toEqual(long(runtimeCatalog()));
  });

  it('detects reordered and repeated properties in an event row', () => {
    const row = '`spawn_mode=agent_spawn_mode; has_message=boolean`';
    const reordered = markdown.replace(row, '`has_message=boolean; spawn_mode=agent_spawn_mode`');
    const repeated = markdown.replace(row, '`spawn_mode=agent_spawn_mode; has_message=boolean; has_message=boolean`');
    expect(reordered).not.toEqual(markdown);
    expect(repeated).not.toEqual(markdown);

    expect(documentedCatalog(reordered)).not.toEqual(runtimeCatalog());
    expect(documentedCatalog(repeated)).not.toEqual(runtimeCatalog());
  });

  it('is exactly what scripts/generate-telemetry-docs.ts writes', () => {
    expect(withTelemetryLists(markdown)).toBe(markdown);
  });

  it('merges two branches that each add a route in a different area (PAN-7239)', () => {
    const withRoute = (route: string) => withTelemetryLists(markdown, {
      ...TELEMETRY_PROPERTY_DOMAINS,
      client_route: [...TELEMETRY_PROPERTY_DOMAINS.client_route, route],
    });
    const dir = mkdtempSync(join(tmpdir(), 'telemetry-merge-'));
    try {
      const [ours, base, theirs] = ['ours', 'base', 'theirs'].map((name) => join(dir, name)) as [string, string, string];
      writeFileSync(ours, withRoute('/api/artifacts/pan-7239-ours'));
      writeFileSync(base, markdown);
      writeFileSync(theirs, withRoute('/api/workspaces/pan-7239-theirs'));
      // git merge-file exits non-zero on a conflict, which makes execFileSync throw.
      const merged = execFileSync('git', ['merge-file', '-p', ours, base, theirs], { encoding: 'utf8' });
      expect(documentedDomains(merged).client_route).toEqual(expect.arrayContaining([
        '/api/artifacts/pan-7239-ours',
        '/api/workspaces/pan-7239-theirs',
      ]));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('registers the telemetry and agent-reference pages in Mintlify navigation', () => {
    const docsConfig = JSON.parse(
      readFileSync(join(repoRoot, 'docs.json'), 'utf8'),
    ) as DocsNavigation;
    const pages = docsConfig.navigation?.tabs?.flatMap((tab) =>
      tab.groups?.flatMap((group) => group.pages ?? []) ?? []
    ) ?? [];

    expect(pages).toContain('configuration/telemetry');
    expect(pages).toContain('reference/posthog-agents');
    expect(() => readFileSync(join(repoRoot, 'configuration', 'telemetry.mdx'), 'utf8')).not.toThrow();
    expect(() => readFileSync(join(repoRoot, 'reference', 'posthog-agents.mdx'), 'utf8')).not.toThrow();
  });
});
