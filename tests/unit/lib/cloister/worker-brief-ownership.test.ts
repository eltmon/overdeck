/**
 * PAN-7864: the real prompts of a registered slot and of the work agent say what an item owns and what it
 * assumes at a shared interface, in the same words for every item that shares it. Only the plan readers are mocked.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { XBriefDocument, XBriefItemMetadata } from '../../../../src/lib/xbrief/types.js';

const mocks = vi.hoisted(() => ({ doc: undefined as unknown }));

vi.mock('../../../../src/lib/xbrief/io.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/lib/xbrief/io.js')>(),
  readWorkspacePlan: () => Effect.succeed(mocks.doc),
  readWorkspacePlanSync: () => mocks.doc,
}));
vi.mock('../../../../src/lib/deft/issue-pipeline.js', () => ({ isDeftPipelineIssue: vi.fn(async () => false) }));
vi.mock('../../../../src/lib/config.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/lib/config.js')>(),
  loadConfigSync: vi.fn(() => ({ trackers: undefined })),
}));
vi.mock('../../../../src/lib/projects.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/lib/projects.js')>(),
  findProjectByPath: vi.fn(() => null),
}));
vi.mock('../../../../src/lib/issue-project-path.js', () => ({ issueProjectConfig: () => null }));

import { buildRegisteredSlotPrompt } from '../../../../src/lib/agents/registered-slot-spawn.js';
import { buildWorkAgentPrompt } from '../../../../src/lib/cloister/work-agent-prompt.js';

const START = 'start one job per event';
const SCENARIO = 'Two deliveries of the same event start one job; a later distinct event on the same issue starts another job';
const SHARED = '- Shared interface "webhook job key": event ID. Used by handler, queue.';
const CONFLICT = '- CONFLICT on shared interface "webhook job key": handler expects "delivery ID", queue expects "event ID". Stop and report this before you build it.';

function plan(items: Record<string, XBriefItemMetadata>, owner?: string): XBriefDocument {
  return {
    xBRIEFInfo: { version: '0.8', created: '2026-01-01T00:00:00Z' },
    plan: {
      id: 'ord-7',
      title: 'Webhook jobs',
      status: 'active',
      metadata: owner ? { integrationChecks: [{ interface: 'webhook job key', owner, check: SCENARIO }] } : {},
      items: Object.entries(items).map(([id, metadata]) => ({ id, title: `Item ${id}`, status: 'pending', metadata })),
      edges: [],
    },
  };
}
const webhook = (handlerExpects: string) => plan({
  handler: { excludes: [START], interfaces: [{ name: 'webhook job key', expects: handlerExpects }] },
  queue: { owns: [START], interfaces: [{ name: 'webhook job key', expects: 'event ID' }] },
  audit: { reviews: [START] },
}, 'queue');

let workspace = '';
const slotPrompt = (slotItemId: string) => buildRegisteredSlotPrompt('ORD-7', workspace, {
  slotItemId, slotIndex: 1, agentId: 'agent-ord-7-1', branch: 'feature/ord-7-slot-1', workspace: join(workspace, 'slot'),
} as Parameters<typeof buildRegisteredSlotPrompt>[2]);
const workPrompt = () => buildWorkAgentPrompt({ issueId: 'ORD-7', env: 'LOCAL', workspacePath: workspace, projectRoot: workspace });

/** The lines of the ownership section, or null when the prompt has none. */
function boundariesOf(prompt: string): string[] | null {
  const section = prompt.split('\n## Ownership and Interfaces\n')[1];
  return section === undefined ? null : section.split('\n\n')[0]!.split('\n');
}

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'overdeck-worker-brief-'));
  mkdirSync(join(workspace, '.pan'), { recursive: true });
});
afterEach(() => rmSync(workspace, { recursive: true, force: true }));

describe('ownership and shared interfaces in the worker prompts', () => {
  it('states what each item owns, leaves alone, reviews and checks', () => {
    mocks.doc = webhook('event ID');
    const check = `- Integration check for "webhook job key", owned by queue: ${SCENARIO}`;

    expect(boundariesOf(slotPrompt('handler'))).toEqual([`- Not yours: ${START} (owned by queue)`, SHARED, check]);
    expect(boundariesOf(slotPrompt('queue'))).toEqual([
      `- You own: ${START}`,
      SHARED,
      check,
      '- You own this integration check. Run it when the work of handler is integrated.',
    ]);
    expect(boundariesOf(slotPrompt('audit'))).toEqual([
      `- Review only: ${START} (owned by queue). Check it independently and do not change it.`,
    ]);
  });

  it('gives the first item of the work prompt the same shared line', async () => {
    mocks.doc = webhook('event ID');
    expect(boundariesOf(await workPrompt())).toContain(SHARED);
  });

  it('shows the same conflict line in both briefs when the texts differ', () => {
    mocks.doc = webhook('delivery ID');
    for (const id of ['handler', 'queue']) {
      expect(boundariesOf(slotPrompt(id))).toContain(CONFLICT);
      expect(slotPrompt(id)).not.toContain('- Shared interface');
    }
  });

  it('gives the interface to an item that only owns its integration check', () => {
    mocks.doc = webhook('event ID');
    (mocks.doc as XBriefDocument).plan.metadata!.integrationChecks![0]!.owner = 'audit';
    expect(boundariesOf(slotPrompt('audit'))!.slice(1)).toEqual([
      SHARED,
      `- Integration check for "webhook job key", owned by audit: ${SCENARIO}`,
      '- You own this integration check. Run it when the work of handler and queue is integrated.',
    ]);
  });

  it('adds no section for a plan without the fields', async () => {
    mocks.doc = plan({ handler: {}, queue: {} });
    expect(boundariesOf(slotPrompt('handler'))).toBeNull();
    expect(boundariesOf(await workPrompt())).toBeNull();
  });
});
