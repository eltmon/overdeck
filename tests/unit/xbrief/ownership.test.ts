import { describe, expect, it } from 'vitest';
import { checkOwnership } from '../../../packages/xbrief/ownership.mjs';

const START = 'start one job per event';
const KEY = 'webhook job key';
const CHECK = {
  interface: KEY,
  owner: 'queue',
  check: 'Two deliveries of the same event start one job; a later distinct event on the same issue starts another job',
};
const key = (expects: string, name = KEY) => ({ interfaces: [{ name, expects }] });
type Items = Record<string, { status?: string; [field: string]: unknown }>;

/** One item per entry, each with its own file. `integrationChecks` is the plan's. */
function plan(items: Items, integrationChecks?: unknown) {
  return {
    plan: {
      metadata: integrationChecks === undefined ? {} : { integrationChecks },
      items: Object.entries(items).map(([id, { status = 'pending', ...metadata }]) => ({
        id,
        status,
        metadata: { files_scope: [`src/${id}.ts`], ...metadata },
      })),
    },
  };
}
const agreed = (): Items => ({
  handler: { excludes: [START], ...key('event ID') },
  queue: { owns: [START], ...key('event ID') },
  audit: { reviews: [START] },
});
const issuesOf = (items: Items, checks?: unknown) => checkOwnership(plan(items, checks)).issues;

describe('checkOwnership', () => {
  it('returns no issue for agreed texts, a named integration owner and a reviewer', () => {
    expect(checkOwnership(plan(agreed(), [CHECK]))).toEqual({ declared: true, issues: [] });
  });

  it('interface-conflict: names both items, both texts and the interface, although no file is shared', () => {
    expect(issuesOf({ ...agreed(), handler: { excludes: [START], ...key('delivery ID') } }, [CHECK])).toEqual([{
      rule: 'interface-conflict',
      severity: 'error',
      itemIds: ['handler', 'queue'],
      message: 'Items handler and queue disagree on "webhook job key": handler expects "delivery ID", queue expects "event ID". Agree on one text and copy it into each item.',
    }]);
  });

  it('interface-conflict: finds two texts inside one item', () => {
    const interfaces = [{ name: KEY, expects: 'delivery ID' }, { name: KEY, expects: 'event ID' }];
    expect(issuesOf({ handler: { interfaces } })).toMatchObject([
      { rule: 'interface-conflict', itemIds: ['handler'], message: expect.stringContaining('handler expects "delivery ID", handler expects "event ID"') },
      { rule: 'interface-one-sided' },
    ]);
  });

  it('compares names without case and extra white space, and keeps the case of expects', () => {
    const doc = (expects: string) => ({
      handler: { excludes: [' Start  one job\nper event '], ...key(expects, ' Webhook  Job Key ') },
      queue: { owns: [START], ...key('eventId') },
    });
    expect(issuesOf(doc(' eventId '), [{ ...CHECK, interface: 'WEBHOOK JOB KEY' }])).toEqual([]);
    expect(issuesOf(doc('eventID'), [CHECK])).toMatchObject([{ rule: 'interface-conflict' }]);
  });

  it('owner-duplicate: names both owners and the behavior', () => {
    expect(issuesOf({ handler: { owns: [START] }, queue: { owns: [START] } })).toMatchObject([
      { rule: 'owner-duplicate', severity: 'error', itemIds: ['handler', 'queue'], message: expect.stringContaining(`Items handler and queue own "${START}"`) },
    ]);
  });

  it.each(['excludes', 'reviews'])('owner-missing: %s names a behavior that no active item owns', (field) => {
    for (const items of [{ handler: { [field]: [START] } }, { handler: { [field]: [START] }, queue: { status: 'cancelled', owns: [START] } }])
      expect(issuesOf(items)).toMatchObject([
        { rule: 'owner-missing', severity: 'error', itemIds: ['handler'], message: expect.stringContaining(`"${START}"`) },
      ]);
  });

  it.each(['excludes', 'reviews'])('ownership-contradiction: one item owns a behavior and also %s it', (field) => {
    expect(issuesOf({ queue: { owns: [START], [field]: [START] } })).toMatchObject([
      { rule: 'ownership-contradiction', severity: 'error', itemIds: ['queue'] },
    ]);
  });

  it('interface-one-sided: warns when only one item declares the interface', () => {
    expect(issuesOf({ handler: key('event ID'), queue: {} })).toMatchObject([
      { rule: 'interface-one-sided', severity: 'warn', itemIds: ['handler'], message: expect.stringContaining(KEY) },
    ]);
  });

  it('integration-owner-missing: names the items that share the interface', () => {
    expect(issuesOf({ handler: key('event ID'), queue: key('event ID') })).toMatchObject([
      { rule: 'integration-owner-missing', severity: 'error', itemIds: ['handler', 'queue'], message: expect.stringContaining(KEY) },
    ]);
  });

  it('integration-owner-missing: says that the owner is cancelled', () => {
    const items = { handler: key('event ID'), queue: key('event ID'), audit: { status: 'cancelled' } };
    expect(issuesOf(items, [{ ...CHECK, owner: 'audit' }])).toMatchObject([
      { rule: 'integration-owner-missing', itemIds: ['handler', 'queue', 'audit'], message: expect.stringContaining('audit, is cancelled') },
    ]);
  });

  it('integration-owner-duplicate: refuses two checks for one interface', () => {
    expect(issuesOf(agreed(), [CHECK, { ...CHECK, owner: 'handler' }])).toMatchObject([
      { rule: 'integration-owner-duplicate', severity: 'error', itemIds: ['handler', 'queue'] },
    ]);
  });

  it('integration-owner-unknown: is the only issue of an owner that is not a plan item', () => {
    expect(issuesOf(agreed(), [{ ...CHECK, owner: 'worker' }])).toMatchObject([
      { rule: 'integration-owner-unknown', severity: 'error', itemIds: ['handler', 'queue'], message: expect.stringContaining('"worker"') },
    ]);
  });

  it('integration-interface-unknown: names the interface that no active item declares', () => {
    expect(issuesOf({ queue: { owns: [START] } }, [CHECK])).toMatchObject([
      { rule: 'integration-interface-unknown', severity: 'error', itemIds: ['queue'], message: expect.stringContaining(`"${KEY}"`) },
    ]);
  });

  it('ownership-invalid: reports each malformed entry and uses it in no other rule', () => {
    const issues = issuesOf(
      { handler: { owns: START, excludes: ['  ', 7], interfaces: [{ name: KEY }, null] }, queue: { reviews: {}, interfaces: null } },
      [{ interface: KEY, owner: 'queue' }],
    );
    expect(issues.map(({ rule, itemIds }) => [rule, ...itemIds])).toEqual([
      ...Array(5).fill(['ownership-invalid', 'handler']),
      ...Array(2).fill(['ownership-invalid', 'queue']),
      ['ownership-invalid'],
    ]);
    expect(issues[1]!.message).toContain('Item handler has an invalid metadata.excludes[0]');
    expect(issues.at(-1)!.message).toContain('The plan has an invalid metadata.integrationChecks[0]');
  });

  it('never throws on a document of another tool', () => {
    for (const doc of [null, 1, {}, { plan: null }, { plan: { items: {} } }, { plan: { items: [null, 3, 'x', { metadata: [] }, { metadata: null }], metadata: 'x' } }])
      expect(checkOwnership(doc as never)).toEqual({ declared: false, issues: [] });
  });

  it('returns nothing for a plan without the fields, or with empty lists', () => {
    expect(checkOwnership(plan({ handler: {}, queue: {} }))).toEqual({ declared: false, issues: [] });
    expect(checkOwnership(plan({ handler: { owns: [], interfaces: [] } }, []))).toEqual({ declared: false, issues: [] });
  });

  it('reads the status through `read` and names an item without an ID by its position', () => {
    const doc = plan({ handler: { owns: [START] }, queue: { owns: [START] } });
    expect(checkOwnership(doc, ({ id }) => (id === 'queue' ? 'cancelled' : 'pending')).issues).toEqual([]);
    delete (doc.plan.items[0] as { id?: string }).id;
    expect(checkOwnership(doc).issues[0]!.itemIds).toEqual(['@0', 'queue']);
  });
});
