import { describe, expect, it } from 'vitest';
import {
  addedIssueWarnings,
  emptyBookTrackerFinding,
  foreignProjectFindings,
  homeMissingFindings,
  trackerFindings,
  unresolvedIssueMessage,
  type OrderIssueSources,
  type OrderIssueTracker,
  type OrderProjectRef,
} from '../../../../src/lib/orders/issue-sources.js';
import type { OrderBookFinding } from '../../../../src/lib/orders/types.js';

const GOTU: OrderProjectRef = { key: 'gotu', name: 'Gotu' };

function sourcesWith(trackerOf: (issueId: string) => OrderIssueTracker, overrides: Partial<OrderIssueSources> = {}): OrderIssueSources {
  return {
    bookProject: null,
    bookTracker: () => null,
    ownerOf: () => null,
    workProjectOf: () => null,
    workPlanDirOf: () => null,
    homeStatusOf: () => ({ kind: 'unclaimed' }),
    trackerOf,
    lookupFailure: () => null,
    ...overrides,
  };
}

describe('trackerFindings', () => {
  it('M-1: one unresolved issue of a project missing credentials', () => {
    const sources = sourcesWith(() => ({ status: 'no-credentials', tracker: 'linear', project: GOTU }));

    const findings = trackerFindings(['GOTU-1'], sources);

    expect(findings).toEqual([{
      code: 'tracker-not-connected',
      issue: 'GOTU-1',
      issues: ['GOTU-1'],
      settingsSection: 'tracker-keys',
      message: "No connected tracker knows GOTU-1. Project Gotu reads its issues from Linear, which is not connected. Add its credentials in Settings → Tracker Keys, or change the project's tracker if its issues live somewhere else.",
    }]);
  });

  it('M-1: two issues join with "and"', () => {
    const sources = sourcesWith(() => ({ status: 'no-credentials', tracker: 'linear', project: GOTU }));

    const [finding] = trackerFindings(['GOTU-1', 'GOTU-2'], sources);

    expect(finding!.message).toContain('No connected tracker knows GOTU-1 and GOTU-2.');
    expect(finding!.issues).toEqual(['GOTU-1', 'GOTU-2']);
  });

  it('M-1: three issues join with a serial "and"', () => {
    const sources = sourcesWith(() => ({ status: 'no-credentials', tracker: 'linear', project: GOTU }));

    const [finding] = trackerFindings(['GOTU-1', 'GOTU-2', 'GOTU-3'], sources);

    expect(finding!.message).toContain('No connected tracker knows GOTU-1, GOTU-2 and GOTU-3.');
  });

  it('M-1: four or more issues give "and <n> more"', () => {
    const sources = sourcesWith(() => ({ status: 'no-credentials', tracker: 'linear', project: GOTU }));

    const [finding] = trackerFindings(['GOTU-1', 'GOTU-2', 'GOTU-3', 'GOTU-4', 'GOTU-5'], sources);

    expect(finding!.message).toContain('No connected tracker knows GOTU-1, GOTU-2, GOTU-3 and 2 more.');
  });

  it('M-2: a GitLab project', () => {
    const sources = sourcesWith(() => ({ status: 'unsupported', project: GOTU }));

    const [finding] = trackerFindings(['GOTU-1'], sources);

    expect(finding).toEqual({
      code: 'tracker-not-connected',
      issue: 'GOTU-1',
      issues: ['GOTU-1'],
      message: 'No connected tracker knows GOTU-1. Project Gotu reads its issues from GitLab, and Overdeck cannot read GitLab issues.',
    });
  });

  it('M-3: a project with no usable tracker', () => {
    const sources = sourcesWith(() => ({ status: 'no-tracker', project: GOTU }));

    const [finding] = trackerFindings(['GOTU-1'], sources);

    expect(finding).toEqual({
      code: 'tracker-not-connected',
      issue: 'GOTU-1',
      issues: ['GOTU-1'],
      message: 'No connected tracker knows GOTU-1. Project Gotu has no usable tracker. Set its tracker in ~/.overdeck/projects.yaml.',
    });
  });

  it('M-4: an unknown prefix', () => {
    const sources = sourcesWith(() => ({ status: 'unregistered', prefix: 'ZORP' }));

    const [finding] = trackerFindings(['ZORP-1'], sources);

    expect(finding).toEqual({
      code: 'tracker-not-connected',
      issue: 'ZORP-1',
      issues: ['ZORP-1'],
      message: 'No connected tracker knows ZORP-1. No registered project has the issue prefix ZORP.',
    });
  });

  it('M-5: an unparseable ID', () => {
    const sources = sourcesWith(() => ({ status: 'unregistered', prefix: null }));

    const [finding] = trackerFindings(['not-an-id'], sources);

    expect(finding).toEqual({
      code: 'tracker-not-connected',
      issue: 'not-an-id',
      issues: ['not-an-id'],
      message: 'No connected tracker knows not-an-id. An issue ID looks like PROJ-123.',
    });
  });

  it('gives no finding for a connected issue', () => {
    const sources = sourcesWith(() => ({ status: 'connected', tracker: 'github', project: null }));

    expect(trackerFindings(['GOTU-1'], sources)).toEqual([]);
  });

  it('groups by owner in first-seen order and keeps a separate group per unknown prefix', () => {
    const otherProject: OrderProjectRef = { key: 'myn', name: 'MYN' };
    const sources = sourcesWith((issueId) => {
      if (issueId.startsWith('GOTU')) return { status: 'no-credentials', tracker: 'linear', project: GOTU };
      if (issueId.startsWith('MYN')) return { status: 'no-credentials', tracker: 'linear', project: otherProject };
      return { status: 'unregistered', prefix: issueId.split('-')[0] ?? null };
    });

    const findings = trackerFindings(['GOTU-1', 'ZORP-1', 'MYN-1', 'GOTU-2', 'ZORP-2'], sources);

    expect(findings.map((finding) => finding.issue)).toEqual(['GOTU-1', 'ZORP-1', 'MYN-1']);
    expect(findings[0]!.issues).toEqual(['GOTU-1', 'GOTU-2']);
    expect(findings[1]!.issues).toEqual(['ZORP-1', 'ZORP-2']);
    expect(findings[2]!.issues).toEqual(['MYN-1']);
  });
});

describe('unresolvedIssueMessage', () => {
  it('M-8: the plain text with no sources', () => {
    expect(unresolvedIssueMessage('PAN-1', undefined)).toBe('PAN-1 could not be found. Correct the number or remove it from the book.');
  });

  it('M-8: the plain text when the tracker is connected and no lookup failed', () => {
    const sources = sourcesWith(() => ({ status: 'connected', tracker: 'linear', project: GOTU }));

    expect(unresolvedIssueMessage('GOTU-1', sources)).toBe('GOTU-1 could not be found. Correct the number or remove it from the book.');
  });

  it('M-6: a connected tracker that did not return the issue, naming the project and the way out', () => {
    const sources = sourcesWith(
      () => ({ status: 'connected', tracker: 'linear', project: GOTU }),
      { lookupFailure: () => 'not-found' },
    );

    expect(unresolvedIssueMessage('GOTU-1', sources)).toBe(
      'GOTU-1 was not found in Linear. Correct the number or remove it from the book. If other issues are missing too, check the tracker of project Gotu.',
    );
  });

  it('M-6: leaves out the project for a GITHUB_REPOS entry with no registered project', () => {
    const sources = sourcesWith(
      () => ({ status: 'connected', tracker: 'github', project: null }),
      { lookupFailure: () => 'not-found' },
    );

    expect(unresolvedIssueMessage('OWNER-REPO-1', sources)).toBe(
      'OWNER-REPO-1 was not found in GitHub. Correct the number or remove it from the book. If other issues are missing too, check the GitHub credentials.',
    );
  });

  it('M-7: a connected tracker Overdeck could not check', () => {
    const sources = sourcesWith(
      () => ({ status: 'connected', tracker: 'jira', project: GOTU }),
      { lookupFailure: () => 'unavailable' },
    );

    expect(unresolvedIssueMessage('GOTU-1', sources)).toBe(
      'Overdeck could not check GOTU-1 in Jira, where project Gotu keeps its issues. It tries again within 10 minutes.',
    );
  });

  it('M-7: leaves out the project for a GITHUB_REPOS entry with no registered project', () => {
    const sources = sourcesWith(
      () => ({ status: 'connected', tracker: 'github', project: null }),
      { lookupFailure: () => 'unavailable' },
    );

    expect(unresolvedIssueMessage('OWNER-REPO-1', sources)).toBe(
      'Overdeck could not check OWNER-REPO-1 in GitHub. It tries again within 10 minutes.',
    );
  });

  it('the reporter\'s project on a machine with a Linear key: connected, lookup not-found, M-6', () => {
    const reporter: OrderProjectRef = { key: 'reporter-project', name: 'Reporter Project' };
    const sources = sourcesWith(
      () => ({ status: 'connected', tracker: 'linear', project: reporter }),
      { lookupFailure: () => 'not-found' },
    );

    const message = unresolvedIssueMessage('RPT-1', sources);

    expect(message).toContain('Reporter Project');
    expect(message).toContain('Linear');
    expect(message).toContain('check the tracker of project');
  });
});

describe('emptyBookTrackerFinding', () => {
  it('M-9: missing credentials, without the "No connected tracker knows" sentence', () => {
    const sources = sourcesWith(() => ({ status: 'connected', tracker: 'linear', project: GOTU }), {
      bookTracker: () => ({ status: 'no-credentials', tracker: 'linear', project: GOTU }),
    });

    expect(emptyBookTrackerFinding('book-1', sources)).toEqual({
      code: 'tracker-not-connected',
      issue: 'book-1',
      settingsSection: 'tracker-keys',
      message: "Project Gotu reads its issues from Linear, which is not connected. Add its credentials in Settings → Tracker Keys, or change the project's tracker if its issues live somewhere else.",
    });
  });

  it('M-9: GitLab', () => {
    const sources = sourcesWith(() => ({ status: 'connected', tracker: 'linear', project: GOTU }), {
      bookTracker: () => ({ status: 'unsupported', project: GOTU }),
    });

    expect(emptyBookTrackerFinding('book-1', sources)).toEqual({
      code: 'tracker-not-connected',
      issue: 'book-1',
      message: 'Project Gotu reads its issues from GitLab, and Overdeck cannot read GitLab issues.',
    });
  });

  it('M-9: no usable tracker', () => {
    const sources = sourcesWith(() => ({ status: 'connected', tracker: 'linear', project: GOTU }), {
      bookTracker: () => ({ status: 'no-tracker', project: GOTU }),
    });

    expect(emptyBookTrackerFinding('book-1', sources)).toEqual({
      code: 'tracker-not-connected',
      issue: 'book-1',
      message: 'Project Gotu has no usable tracker. Set its tracker in ~/.overdeck/projects.yaml.',
    });
  });

  it('returns null when the book tracker is connected', () => {
    const sources = sourcesWith(() => ({ status: 'connected', tracker: 'linear', project: GOTU }), {
      bookTracker: () => ({ status: 'connected', tracker: 'linear', project: GOTU }),
    });

    expect(emptyBookTrackerFinding('book-1', sources)).toBeNull();
  });

  it('returns null when the book project is unknown', () => {
    const sources = sourcesWith(() => ({ status: 'connected', tracker: 'linear', project: GOTU }), {
      bookTracker: () => null,
    });

    expect(emptyBookTrackerFinding('book-1', sources)).toBeNull();
  });
});

describe('addedIssueWarnings', () => {
  function finding(overrides: Partial<OrderBookFinding>): OrderBookFinding {
    return { code: 'tracker-not-connected', issue: 'GOTU-1', message: 'msg', ...overrides };
  }

  it('keeps a tracker-not-connected finding naming one of the added issues', () => {
    const f = finding({ issues: ['GOTU-1', 'GOTU-2'] });

    expect(addedIssueWarnings({ blocks: [f], warns: [] }, ['GOTU-1'], [])).toEqual([f]);
  });

  it('drops a finding about issues the add did not touch', () => {
    const f = finding({ issue: 'GOTU-9', issues: ['GOTU-9'] });

    expect(addedIssueWarnings({ blocks: [f], warns: [] }, ['GOTU-1'], [])).toEqual([]);
  });

  it('keeps issue-store-unavailable regardless of which issue it names', () => {
    const f = finding({ code: 'issue-store-unavailable', issue: 'some-book-id' });

    expect(addedIssueWarnings({ blocks: [f], warns: [] }, ['GOTU-1'], [])).toEqual([f]);
  });

  it('keeps issue-not-open and foreign-project, drops codes outside the add vocabulary', () => {
    const open = finding({ code: 'issue-not-open', issue: 'GOTU-1' });
    const foreign = finding({ code: 'foreign-project', issue: 'GOTU-1' });
    const empty = finding({ code: 'empty-book', issue: 'book-1' });
    const cycle = finding({ code: 'prerequisite-cycle', issue: 'GOTU-1' });

    const result = addedIssueWarnings({ blocks: [empty, cycle], warns: [open, foreign] }, ['GOTU-1'], []);

    expect(result).toEqual([open, foreign]);
  });

  it('matches without the issue field when only issues is given, case-insensitively', () => {
    const f = finding({ issue: 'gotu-1', issues: ['gotu-1'] });

    expect(addedIssueWarnings({ blocks: [f], warns: [] }, ['GOTU-1'], [])).toEqual([f]);
  });

  it('closed-add-warning.ac4-lib: a closed added issue with no existing finding gives one issue-not-open', () => {
    const result = addedIssueWarnings({ blocks: [], warns: [] }, ['GOTU-1'], ['GOTU-1']);

    expect(result).toEqual([{ code: 'issue-not-open', issue: 'GOTU-1', message: 'GOTU-1 is already closed, so nothing will start for it.' }]);
  });

  it('closed-add-warning.ac4: a closed issue that was not added gives no finding', () => {
    const result = addedIssueWarnings({ blocks: [], warns: [] }, ['GOTU-1'], ['GOTU-9']);

    expect(result).toEqual([]);
  });

  it('a closed added issue that validation already reported gives one finding, not two', () => {
    const open = finding({ code: 'issue-not-open', issue: 'GOTU-1', message: 'GOTU-1 could not be found.' });

    const result = addedIssueWarnings({ blocks: [], warns: [open] }, ['GOTU-1'], ['GOTU-1']);

    expect(result).toEqual([open]);
  });

  it('an added issue closed without its work gives the abandoned finding only (PAN-7627)', () => {
    const abandoned = finding({ code: 'issue-abandoned', issue: 'GOTU-1' });

    expect(addedIssueWarnings({ blocks: [abandoned], warns: [] }, ['GOTU-1'], ['GOTU-1'])).toEqual([abandoned]);
  });

  it('matches closed issue ids case-insensitively', () => {
    const result = addedIssueWarnings({ blocks: [], warns: [] }, ['gotu-1'], ['gotu-1']);

    expect(result).toEqual([{ code: 'issue-not-open', issue: 'GOTU-1', message: 'GOTU-1 is already closed, so nothing will start for it.' }]);
  });
});

describe('homeMissingFindings (PAN-7807)', () => {
  const missing = (prefix: string, keys: string[], message: string) => ({
    kind: 'missing' as const, prefix, message, sharers: keys.map((key) => ({ key, name: key.toUpperCase() })),
  });
  const connected = () => ({ status: 'connected' as const, tracker: 'jira' as const, project: GOTU });

  it('gives one finding per prefix, with every ticket, that names the sharers and the command', () => {
    const sources = sourcesWith(connected, {
      homeStatusOf: (id) => (id.startsWith('ACME') ? missing('ACME', ['analytics', 'monolith'], 'x')
        : id === 'US12' ? missing('US', ['east', 'west'], 'US12 has no home project. The one text.') : { kind: 'unclaimed' }),
    });

    expect(homeMissingFindings(['ACME-1', 'US12', 'ACME-2', 'PAN-1', 'ACME-3', 'ACME-4', 'ACME-5'], sources, 'book-1')).toEqual([
      {
        code: 'home-missing',
        issue: 'ACME-1',
        issues: ['ACME-1', 'ACME-2', 'ACME-3', 'ACME-4', 'ACME-5'],
        message: 'ACME-1, ACME-2, ACME-3 and 2 more have no home project. The prefix ACME is shared by analytics and monolith. Choose their homes on the order book\'s page, or list them with "pan project home --book book-1".',
      },
      { code: 'home-missing', issue: 'US12', issues: ['US12'], message: 'US12 has no home project. The one text.' },
    ]);
  });

  it('is part of what an add answers', () => {
    const finding: OrderBookFinding = { code: 'home-missing', issue: 'ACME-1', issues: ['ACME-1', 'ACME-2'], message: 'm' };

    expect(addedIssueWarnings({ blocks: [finding], warns: [] }, ['ACME-2'], [])).toEqual([finding]);
    expect(addedIssueWarnings({ blocks: [finding], warns: [] }, ['ACME-9'], [])).toEqual([]);
  });
});

describe('foreignProjectFindings', () => {
  const MYN: OrderProjectRef = { key: 'myn', name: 'MYN' };

  function sourcesOwnedBy(ownerOf: (issueId: string) => OrderProjectRef | null): OrderIssueSources {
    return {
      bookProject: GOTU,
      bookTracker: () => null,
      ownerOf,
      workProjectOf: ownerOf,
      workPlanDirOf: () => null,
      homeStatusOf: () => ({ kind: 'unclaimed' }),
      trackerOf: () => ({ status: 'connected', tracker: 'linear', project: GOTU }),
      lookupFailure: () => null,
    };
  }

  it('M-10: one foreign issue', () => {
    const sources = sourcesOwnedBy((id) => (id === 'MYN-1' ? MYN : GOTU));

    const findings = foreignProjectFindings(['MYN-1'], sources);

    expect(findings).toEqual([{
      code: 'foreign-project',
      issue: 'MYN-1',
      issues: ['MYN-1'],
      message: 'MYN-1 belongs to project MYN, not Gotu. Its work runs in MYN.',
    }]);
  });

  it('M-10: two foreign issues of the same owner use the plural text', () => {
    const sources = sourcesOwnedBy((id) => (id.startsWith('MYN') ? MYN : GOTU));

    const findings = foreignProjectFindings(['MYN-1', 'MYN-2'], sources);

    expect(findings).toEqual([{
      code: 'foreign-project',
      issue: 'MYN-1',
      issues: ['MYN-1', 'MYN-2'],
      message: 'MYN-1 and MYN-2 belong to project MYN, not Gotu. Their work runs in MYN.',
    }]);
  });

  it('gives no finding for the book project\'s own issue', () => {
    const sources = sourcesOwnedBy(() => GOTU);

    expect(foreignProjectFindings(['GOTU-1'], sources)).toEqual([]);
  });

  it('gives no finding for an issue without an owner', () => {
    const sources = sourcesOwnedBy(() => null);

    expect(foreignProjectFindings(['ZZZ-1'], sources)).toEqual([]);
  });

  it('gives no finding with no book project', () => {
    const sources: OrderIssueSources = {
      bookProject: null,
      bookTracker: () => null,
      ownerOf: () => MYN,
      workProjectOf: () => MYN,
      workPlanDirOf: () => null,
      homeStatusOf: () => ({ kind: 'unclaimed' }),
      trackerOf: () => ({ status: 'connected', tracker: 'linear', project: MYN }),
      lookupFailure: () => null,
    };

    expect(foreignProjectFindings(['MYN-1'], sources)).toEqual([]);
  });

  it('shared-prefix-warning.ac2: M-12 is exact for one shared-prefix issue and for two', () => {
    const sharedOne: OrderIssueSources = {
      bookProject: GOTU,
      bookTracker: () => null,
      ownerOf: () => GOTU,
      workProjectOf: () => MYN,
      workPlanDirOf: () => null,
      homeStatusOf: () => ({ kind: 'unclaimed' }),
      trackerOf: () => ({ status: 'connected', tracker: 'linear', project: GOTU }),
      lookupFailure: () => null,
    };

    expect(foreignProjectFindings(['GOTU-9'], sharedOne)).toEqual([{
      code: 'foreign-project',
      issue: 'GOTU-9',
      issues: ['GOTU-9'],
      message: 'The work of GOTU-9 runs in MYN, not Gotu: both projects use the same issue prefix, and its home is MYN.',
    }]);

    expect(foreignProjectFindings(['GOTU-9', 'GOTU-10'], sharedOne)).toEqual([{
      code: 'foreign-project',
      issue: 'GOTU-9',
      issues: ['GOTU-9', 'GOTU-10'],
      message: 'The work of GOTU-9 and GOTU-10 runs in MYN, not Gotu: both projects use the same issue prefix, and their home is MYN.',
    }]);
  });

  it('shared-prefix-warning.ac3: a shared-prefix group and a foreign group give two findings', () => {
    const sources: OrderIssueSources = {
      bookProject: GOTU,
      bookTracker: () => null,
      ownerOf: (id) => (id === 'GOTU-9' ? GOTU : MYN),
      workProjectOf: () => MYN,
      workPlanDirOf: () => null,
      homeStatusOf: () => ({ kind: 'unclaimed' }),
      trackerOf: () => ({ status: 'connected', tracker: 'linear', project: GOTU }),
      lookupFailure: () => null,
    };

    const findings = foreignProjectFindings(['GOTU-9', 'MYN-1'], sources);

    expect(findings).toEqual([
      {
        code: 'foreign-project',
        issue: 'GOTU-9',
        issues: ['GOTU-9'],
        message: 'The work of GOTU-9 runs in MYN, not Gotu: both projects use the same issue prefix, and its home is MYN.',
      },
      {
        code: 'foreign-project',
        issue: 'MYN-1',
        issues: ['MYN-1'],
        message: 'MYN-1 belongs to project MYN, not Gotu. Its work runs in MYN.',
      },
    ]);
  });

  it('shared-prefix-warning.ac5: no finding when the work project is the book project', () => {
    const sources: OrderIssueSources = {
      bookProject: GOTU,
      bookTracker: () => null,
      ownerOf: () => MYN,
      workProjectOf: () => GOTU,
      workPlanDirOf: () => null,
      homeStatusOf: () => ({ kind: 'unclaimed' }),
      trackerOf: () => ({ status: 'connected', tracker: 'linear', project: GOTU }),
      lookupFailure: () => null,
    };

    expect(foreignProjectFindings(['GOTU-1'], sources)).toEqual([]);
  });
});
