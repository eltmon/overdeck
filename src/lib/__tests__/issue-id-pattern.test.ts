/**
 * PAN-6605: one table over every core id lookup. A Rally id (`US100`) is read back from the names
 * Overdeck makes, and a `PREFIX-123` name gives the value it gave before.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { isValidAgentDirectoryName } from '../agent-directory-cleanup.js';
import { issueHasPrefix, isRallyId, RALLY_ID_LOWER, rallyIdInAgentName } from '../issue-id-pattern.js';
import { parseIssueId } from '../issue-id.js';
import { issueIdFromBranch as derivedIssueIdFromBranch } from '../overdeck/derived-issue-state.js';
import { issueIdFromBranch as webhookIssueIdFromBranch } from '../webhook-handlers.js';
import { findPlanSync, issueIdFromWorkspacePath } from '../xbrief/io.js';
import { parseXBriefFilename } from '../xbrief/lifecycle.js';

interface Row { id: string; workspace: string | null; branch: string | null; spec: string | null; agent: boolean }

const ROWS: Row[] = [
  { id: 'eng-100', workspace: 'ENG-100', branch: 'ENG-100', spec: 'ENG-100', agent: true },
  { id: 'pan-6605', workspace: 'PAN-6605', branch: 'PAN-6605', spec: 'PAN-6605', agent: true },
  // A prefix with digits works only where the reader already allowed digits (D-2).
  { id: 't2oosdp-5', workspace: null, branch: null, spec: 'T2OOSDP-5', agent: false },
  { id: 'us100', workspace: 'US100', branch: 'US100', spec: 'US100', agent: true },
  { id: 'de100', workspace: 'DE100', branch: 'DE100', spec: 'DE100', agent: true },
  { id: 'f29698', workspace: 'F29698', branch: 'F29698', spec: 'F29698', agent: true },
  { id: 'update2', workspace: null, branch: null, spec: null, agent: false },
  { id: 'us100abc', workspace: null, branch: null, spec: null, agent: false },
];

describe('core id lookups', () => {
  it.each(ROWS)('$id', ({ id, workspace, branch, spec, agent }) => {
    expect(issueIdFromWorkspacePath(`/p/workspaces/feature-${id}`)).toBe(workspace);
    expect(derivedIssueIdFromBranch(`feature/${id}`)).toBe(branch);
    expect(webhookIssueIdFromBranch(`feature/${id}`)).toBe(branch);
    expect(parseXBriefFilename(`2026-01-01-${id.toUpperCase()}-x.xbrief.json`)?.issueId ?? null).toBe(spec);
    expect(isValidAgentDirectoryName(`agent-${id}`)).toBe(agent);
    expect(isValidAgentDirectoryName(`agent-${id}-review`)).toBe(agent);
  });

  it('reads no issue from main, and strike and bypass only in the webhook copy', () => {
    expect(derivedIssueIdFromBranch('main')).toBeNull();
    expect(webhookIssueIdFromBranch('main')).toBeNull();
    expect(derivedIssueIdFromBranch('strike/us100')).toBeNull();
    expect(webhookIssueIdFromBranch('strike/us100')).toBe('US100');
    expect(webhookIssueIdFromBranch('bypass/de100')).toBe('DE100');
  });
});

describe('findPlanSync', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'rally-plan-')); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  it.each(['US100', 'DE100', 'ENG-100'])('finds the plan of %s and not another issue\'s', (id) => {
    const workspace = join(root, 'workspaces', `feature-${id.toLowerCase()}`);
    const specs = join(workspace, '.pan', 'specs');
    mkdirSync(specs, { recursive: true });
    for (const other of ['US100', 'DE100', 'ENG-100']) {
      writeFileSync(
        join(specs, `2026-01-01-${other}-cart.xbrief.json`),
        JSON.stringify({ xBRIEFInfo: { version: '0.8' }, plan: { id: other.toLowerCase(), title: other, status: 'proposed', items: [] } }),
      );
    }
    expect(findPlanSync(workspace)).toBe(join(specs, `2026-01-01-${id}-cart.xbrief.json`));
  });
});

describe('the leaf', () => {
  it('isRallyId takes the whole text in any case', () => {
    expect(['US100', 'us100', 'F1', 'TA2', 'TC3', 'DE4'].every(isRallyId)).toBe(true);
    expect(['US', 'US-100', 'US100abc', 'xUS100', 'US100;x', 'US100\n', 'PAN-1', '100'].some(isRallyId)).toBe(false);
  });

  it('rallyIdInAgentName reads the id up to a dash or the end', () => {
    expect(rallyIdInAgentName('agent-us100')).toBe('US100');
    expect(rallyIdInAgentName('planning-de100')).toBe('DE100');
    expect(rallyIdInAgentName('strike-f5-slot-2')).toBe('F5');
    expect(rallyIdInAgentName('agent-pan-6605')).toBeNull();
    expect(rallyIdInAgentName('agent-us100abc')).toBeNull();
    expect(rallyIdInAgentName('conv-us100')).toBeNull();
  });

  it('issueHasPrefix compares the whole prefix', () => {
    expect(issueHasPrefix('US100', 'US')).toBe(true);
    expect(issueHasPrefix('us100', 'us')).toBe(true);
    expect(issueHasPrefix('US100', 'U')).toBe(false);
    expect(issueHasPrefix('US100', 'USX')).toBe(false);
    expect(issueHasPrefix('PAN-7', 'PAN')).toBe(true);
    expect(issueHasPrefix('PANX-7', 'PAN')).toBe(false);
  });

  it('RALLY_ID_LOWER reads lower case only', () => {
    expect(new RegExp(`^${RALLY_ID_LOWER}$`).test('us100')).toBe(true);
    expect(new RegExp(`^${RALLY_ID_LOWER}$`).test('US100')).toBe(false);
  });

  it('parseIssueId still parses a Rally id', () => {
    expect(parseIssueId('de118304')).toMatchObject({ prefix: 'DE', number: 118304, normalized: 'de118304', format: 'rally' });
  });
});
