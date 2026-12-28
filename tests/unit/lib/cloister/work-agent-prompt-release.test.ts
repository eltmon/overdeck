/**
 * PAN-6944 release-consume: a consumer task whose release wait is satisfied
 * gets the verified tag, tag object, commit and the package retry rule in its
 * work prompt; a plan without release prerequisites gets no release section.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { XBriefDocument, XBriefItem } from '../../../../src/lib/xbrief/types.js';

const mocks = vi.hoisted(() => ({ readWorkspacePlan: vi.fn() }));

vi.mock('../../../../src/lib/workspace-manager/issue-members.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/lib/workspace-manager/issue-members.js')>(),
  hasRegisteredMembers: vi.fn(() => false),
}));
vi.mock('../../../../src/lib/xbrief/io.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/lib/xbrief/io.js')>(),
  readWorkspacePlan: mocks.readWorkspacePlan,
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

import { buildWorkAgentPrompt } from '../../../../src/lib/cloister/work-agent-prompt.js';
import { pinReleaseReceipt } from '../../../../src/lib/orders/release-prereqs.js';
import { createActiveSlice } from '../../../../src/lib/xbrief/dag.js';

const OBJECT = 'a'.repeat(40);
const COMMIT = 'c'.repeat(40);
const LIBRARY = { project: 'library', issue: 'LIB-7', tag: 'v2.4.0' };
const RETRY_RULE = 'rerun the install and the dependency test (the item\'s `metadata.verify_commands`) after 1, 2 and 4 minutes. If it still fails, block the item (`pan task block`) with the registry error. Any other install error blocks the item immediately.';

let root = '';
let homeWs = '';

function item(id: string, extra: Partial<XBriefItem> = {}): XBriefItem {
  return { id, title: `Item ${id}`, status: 'pending', ...extra } as XBriefItem;
}

function plan(items: XBriefItem[]): XBriefDocument {
  return {
    xBRIEFInfo: { version: '0.8' },
    plan: { id: 'SVC-42', title: 'Service plan', status: 'active', items, edges: [] },
  } as unknown as XBriefDocument;
}

const bump = (status: XBriefItem['status'] = 'pending') => item('bump', {
  status,
  releasePrereqs: [LIBRARY],
  metadata: { verify_commands: ['npm install', 'npm test -- library'] },
});

function pin(itemId: string, tag = LIBRARY.tag): void {
  pinReleaseReceipt('SVC-42', {
    version: 1,
    issue: 'SVC-42',
    itemId,
    revision: 'r1',
    evidence: [{ ...LIBRARY, tag, object: OBJECT, commit: COMMIT }],
  }, {}, { workspacePath: () => homeWs });
}

async function prompt(): Promise<string> {
  return buildWorkAgentPrompt({ issueId: 'SVC-42', env: 'LOCAL', workspacePath: homeWs, projectRoot: join(root, 'service') });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'overdeck-work-prompt-release-'));
  homeWs = join(root, 'service', 'workspaces', 'feature-svc-42');
  mkdirSync(homeWs, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  vi.clearAllMocks();
});

describe('work prompt for a satisfied release wait', () => {
  it('release-consume.ac1: contains the tag, the tag object, the commit ID and the retry rule', async () => {
    mocks.readWorkspacePlan.mockReturnValue(Effect.succeed(plan([item('first'), bump()])));
    pin('bump');

    const text = await prompt();

    expect(text).toContain('## Released Dependencies');
    expect(text).toContain('### `bump` (Item bump)');
    expect(text).toContain(`- \`library\` tag \`v2.4.0\` (from LIB-7): tag object \`${OBJECT}\`, commit \`${COMMIT}\`, version \`2.4.0\``);
    expect(text).toContain('  - `npm install`');
    expect(text).toContain('  - `npm test -- library`');
    expect(text).toContain('Update the dependency the PRD names to the exact released version, in the target manifest and in its lockfile');
    expect(text).toContain('Run the verification command the PRD names.');
    expect(text).toContain(RETRY_RULE);
  }, 60_000);

  it('prints no release section when the receipt pins another tag', async () => {
    mocks.readWorkspacePlan.mockReturnValue(Effect.succeed(plan([item('first'), bump()])));
    pin('bump', 'v2.3.0');

    expect(await prompt()).not.toContain('Released Dependencies');
  }, 60_000);

  it('uses a receipt of this issue that pins the same triple for another item', async () => {
    mocks.readWorkspacePlan.mockReturnValue(Effect.succeed(plan([item('first'), bump()])));
    pin('other');

    expect(await prompt()).toContain(`commit \`${COMMIT}\``);
  }, 60_000);

  it('prints no version for a tag that is not plain semver', async () => {
    const prefixed = { ...LIBRARY, tag: 'library-v2.4.0' };
    mocks.readWorkspacePlan.mockReturnValue(Effect.succeed(plan([item('first'), item('bump', { releasePrereqs: [prefixed] })])));
    pin('bump', prefixed.tag);

    const text = await prompt();
    expect(text).toContain(`- \`library\` tag \`library-v2.4.0\` (from LIB-7): tag object \`${OBJECT}\`, commit \`${COMMIT}\`\n`);
    expect(text).not.toContain('version `');
  }, 60_000);

  it('prints no release section for a completed item', async () => {
    mocks.readWorkspacePlan.mockReturnValue(Effect.succeed(plan([item('first'), bump('completed')])));
    pin('bump');

    expect(await prompt()).not.toContain('Released Dependencies');
  }, 60_000);
});

describe('work prompt for an order book release wait', () => {
  it('prints the book receipt pinned at the work start, for a plan with no task waits', async () => {
    mocks.readWorkspacePlan.mockReturnValue(Effect.succeed(plan([item('first')])));
    pinReleaseReceipt('SVC-42', {
      version: 1,
      issue: 'SVC-42',
      revision: 'book:library/library-rollout',
      evidence: [{ ...LIBRARY, object: OBJECT, commit: COMMIT }],
    }, {}, { workspacePath: () => homeWs });
    const text = await prompt();
    expect(text).toContain('### Order book release wait (library/library-rollout)');
    expect(text).toContain(`- \`library\` tag \`v2.4.0\` (from LIB-7): tag object \`${OBJECT}\`, commit \`${COMMIT}\`, version \`2.4.0\``);
    expect(text).toContain(RETRY_RULE);
  });
});

describe('work prompt for a plan without release prerequisites', () => {
  it('release-consume.ac2: contains no release section and the slice block is unchanged', async () => {
    const doc = plan([item('one'), item('two')]);
    mocks.readWorkspacePlan.mockReturnValue(Effect.succeed(doc));
    pin('one');

    const text = await prompt();

    expect(text).not.toContain('Released Dependencies');
    expect(text).not.toContain('metadata.verify_commands');
    const slice = createActiveSlice(doc, { issueId: 'SVC-42', itemId: 'one', currentItemIds: ['one'], synthesisOutputs: undefined });
    expect(text).toContain([
      '## Active xBRIEF Slice (Canonical Task Graph)',
      '',
      slice.prompt,
      '',
      '_The merged xBRIEF is the canonical task authority._',
    ].join('\n'));
  }, 60_000);
});
