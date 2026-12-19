/**
 * PAN-6658 WI-6: proposed changes from plan files_scope.
 *
 * Fixture git calls run isolated from the session running the tests (agent
 * git guard stripped from PATH, clean identity).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { XBriefDocument, XBriefItem } from '../../xbrief/types.js';
import { planChanges, readIssuePlan, readPlanFile } from '../source-plan.js';

const fixtureEnv: NodeJS.ProcessEnv = (() => {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: (process.env.PATH ?? '').split(':').filter((s) => !s.endsWith('/git-guard')).join(':'),
    OVERDECK_PAN_GIT_OP: '1',
    GIT_AUTHOR_NAME: 'arch-map', GIT_AUTHOR_EMAIL: 'arch-map@example.test',
    GIT_COMMITTER_NAME: 'arch-map', GIT_COMMITTER_EMAIL: 'arch-map@example.test',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgSign', GIT_CONFIG_VALUE_0: 'false',
  };
  delete env.OVERDECK_AGENT_ID;
  delete env.OVERDECK_CONVERSATION;
  return env;
})();

const TWO_REPOS = [{ key: 'api', path: 'api' }, { key: 'fe', path: 'frontend' }];
const DIRS = new Map([['api', '/p/api'], ['fe', '/p/frontend']]);

function item(id: string, files: string[], status: XBriefItem['status'] = 'pending'): XBriefItem {
  return { id, title: `Item ${id}`, status, metadata: { files_scope: files } } as XBriefItem;
}

function plan(items: XBriefItem[], id = 'pan-77'): XBriefDocument {
  return { xBRIEFInfo: { version: '0.8' }, plan: { id, title: 'Plan', status: 'running', items } } as XBriefDocument;
}

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-6658-source-plan-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('planChanges', () => {
  it('tags each file of a two-repo plan with its repo key', () => {
    const { changes, warnings } = planChanges(plan([item('a', ['api/src/A.java', 'frontend/src/b.ts'])]), 'spec', TWO_REPOS, DIRS, 'myn');
    expect(warnings).toEqual([]);
    expect(changes.map((c) => [c.state, c.repo, c.path, c.absolutePath])).toEqual([
      ['proposed', 'api', 'src/A.java', '/p/api/src/A.java'],
      ['proposed', 'fe', 'src/b.ts', '/p/frontend/src/b.ts'],
    ]);
    expect(changes[0].source).toEqual({ kind: 'plan-item', issueId: 'PAN-77', plan: 'spec', itemId: 'a', itemTitle: 'Item a' });
  });

  it('skips cancelled items and keeps completed ones', () => {
    const doc = plan([item('gone', ['api/src/X.java'], 'cancelled'), item('done', ['api/src/Y.java'], 'completed')]);
    expect(planChanges(doc, 'spec', TWO_REPOS, DIRS, 'myn').changes.map((c) => c.path)).toEqual(['src/Y.java']);
  });

  it('drops bookkeeping paths', () => {
    const doc = plan([item('a', ['.pan/specs/x.json', 'api/.overdeck/memory/m.md', 'api/.pan/drafts/d.md'])]);
    expect(planChanges(doc, 'spec', TWO_REPOS, DIRS, 'myn')).toEqual({ changes: [], warnings: [] });
  });

  it('warns once, naming the item, for a path in no repo', () => {
    const { changes, warnings } = planChanges(plan([item('a', ['docs/x.md'])]), 'spec', TWO_REPOS, DIRS, 'myn');
    expect(changes).toEqual([]);
    expect(warnings).toEqual(['files_scope entry "docs/x.md" in item a names no repo of project myn']);
  });

  it('keeps a glob entry as its path with no absolutePath', () => {
    const { changes } = planChanges(plan([item('a', ['src/lib/x/*.ts'])]), 'spec', [{ key: 'overdeck', path: '.' }], new Map([['overdeck', '/p']]), 'overdeck');
    expect(changes).toMatchObject([{ repo: 'overdeck', path: 'src/lib/x/*.ts', absolutePath: null }]);
  });
});

describe('readIssuePlan', () => {
  function git(cwd: string, args: string[]): void {
    execFileSync('git', args, { cwd, env: fixtureEnv, stdio: 'ignore' });
  }

  it('reads a spec committed only on the feature branch and applies continue-file statuses', async () => {
    const home = join(root, 'home');
    mkdirSync(home);
    git(home, ['init', '--quiet', '-b', 'main']);
    writeFileSync(join(home, 'README.md'), 'x\n');
    git(home, ['add', 'README.md']);
    git(home, ['commit', '--quiet', '-m', 'init']);
    git(home, ['switch', '--quiet', '-c', 'feature/pan-77']);
    mkdirSync(join(home, '.pan', 'specs'), { recursive: true });
    const spec = plan([item('keep', ['src/a.ts']), item('drop', ['src/b.ts'])]);
    writeFileSync(join(home, '.pan', 'specs', '2026-12-18-PAN-77-demo.xbrief.json'), JSON.stringify(spec));
    git(home, ['add', '.pan']);
    git(home, ['commit', '--quiet', '-m', 'plan']);
    git(home, ['switch', '--quiet', 'main']);
    mkdirSync(join(home, '.pan', 'continues'), { recursive: true });
    writeFileSync(join(home, '.pan', 'continues', 'PAN-77.xbrief.json'), JSON.stringify({ items: { drop: { status: 'cancelled' } } }));

    const found = await readIssuePlan('PAN-77', home, null);
    if (!found) throw new Error('expected the plan on the feature branch');
    expect(found.label).toBe('refs/heads/feature/pan-77:.pan/specs/2026-12-18-PAN-77-demo.xbrief.json');
    const { changes } = planChanges(found.doc, found.label, [{ key: 'demo', path: '.' }], new Map(), 'demo');
    expect(changes.map((c) => c.path)).toEqual(['src/a.ts']);
  });

  it('returns null when the issue has no plan', async () => {
    const home = join(root, 'empty');
    mkdirSync(home);
    git(home, ['init', '--quiet', '-b', 'main']);
    expect(await readIssuePlan('PAN-78', home, null)).toBeNull();
  });
});

describe('readPlanFile', () => {
  it('reads a plan file and labels it with its path', async () => {
    const file = join(root, 'plan.xbrief.json');
    writeFileSync(file, JSON.stringify(plan([item('a', ['src/a.ts'])])));
    const { doc, label } = await readPlanFile(file);
    expect(label).toBe(file);
    expect(doc.plan.items.map((i) => i.id)).toEqual(['a']);
  });
});
