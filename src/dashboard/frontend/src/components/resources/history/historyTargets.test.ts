import { act, cleanup, render } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  HeldAgent,
  HeldIssue,
  HeldResources,
  HostProcessResource,
  ResourceHistoryAnnotation,
  ResourceHistoryAnnotationTarget,
} from '../../../types';
import { AgentGroupsSection } from '../AgentGroupsSection';
import { HeldByIssueSection } from '../HeldByIssueSection';
import { HostProcessesSection } from '../HostProcessesSection';
import {
  annotationLink,
  highlightRow,
  openAnnotationLink,
  resolveAnnotationRow,
  REVEAL_ROW_EVENT,
} from './historyTargets';

function agent(overrides: Partial<HeldAgent>): HeldAgent {
  return {
    paneId: 'w1:p1',
    agentId: 'agent-x',
    issueId: null,
    role: 'work',
    state: 'working',
    model: 'm',
    harness: 'claude-code',
    workspace: null,
    lastActivity: null,
    memoryBytes: null,
    conversation: null,
    ...overrides,
  } as HeldAgent;
}

function issue(issueId: string, liveAgents: HeldAgent[] = []): HeldIssue {
  return { issueId, liveAgents } as unknown as HeldIssue;
}

function held(overrides: Partial<HeldResources> = {}): HeldResources {
  return { issues: [], conversations: [], finished: [], unmanagedPanes: [], liveAgentCount: 0, ...overrides };
}

function annotation(target: Partial<ResourceHistoryAnnotationTarget>): ResourceHistoryAnnotation {
  return {
    ts: '2026-12-03T00:00:00.000Z',
    label: 'Load spike',
    targetKind: 'host-process',
    targetId: 'host',
    target: { issueId: null, agentId: null, conversationName: null, processLabel: null, pids: [], ...target },
  };
}

const hostProcesses = [
  { id: 'chrome-headless', pids: [11, 12] },
  { id: 'java', pids: [40] },
] as unknown as HostProcessResource[];

describe('resolveAnnotationRow', () => {
  const page = held({
    issues: [issue('PAN-1', [agent({ agentId: 'agent-pan-1', paneId: 'w1:p1' })]), issue('MIN-9')],
    conversations: [
      agent({ agentId: 'conv-20261203-3743', paneId: 'w2:p8' }),
      agent({ agentId: 'conv-flywheel', paneId: 'w3:p1', conversation: { id: 5, name: 'conv-flywheel', title: null } }),
    ],
    finished: [agent({ agentId: 'agent-pan-2', paneId: 'w4:p2' })],
  });

  it('maps a live agent to its issue, conversation or finished row', () => {
    expect(resolveAnnotationRow(annotation({ agentId: 'agent-pan-1' }), page, hostProcesses)).toBe('issue:PAN-1');
    expect(resolveAnnotationRow(annotation({ agentId: 'conv-20261203-3743' }), page, hostProcesses)).toBe('conversation:w2:p8');
    expect(resolveAnnotationRow(annotation({ agentId: 'agent-pan-2' }), page, hostProcesses)).toBe('finished:w4:p2');
  });

  it('falls back to the conversation name, then the issue, then the pids', () => {
    expect(resolveAnnotationRow(annotation({ agentId: 'conv-flywheel-old', conversationName: 'conv-flywheel' }), page, hostProcesses))
      .toBe('conversation:w3:p1');
    expect(resolveAnnotationRow(annotation({ agentId: 'agent-min-9-review', issueId: 'MIN-9' }), page, hostProcesses)).toBe('issue:MIN-9');
    expect(resolveAnnotationRow(annotation({ pids: [99, 12] }), page, hostProcesses)).toBe('process:chrome-headless');
  });

  it('returns null when nothing on the page matches', () => {
    expect(resolveAnnotationRow(annotation({ agentId: 'agent-gone', issueId: 'PAN-404', pids: [7] }), page, hostProcesses)).toBeNull();
    expect(resolveAnnotationRow({ ...annotation({}), target: undefined }, page, hostProcesses)).toBeNull();
    expect(resolveAnnotationRow(annotation({ agentId: 'agent-pan-1' }), undefined, [])).toBeNull();
  });
});

describe('annotationLink', () => {
  it('prefers the issue over the conversation, else null', () => {
    expect(annotationLink(annotation({ issueId: 'PAN-5448', conversationName: 'notes' }))).toEqual({ kind: 'issue', issueId: 'PAN-5448' });
    expect(annotationLink(annotation({ conversationName: 'notes' }))).toEqual({ kind: 'conversation', name: 'notes' });
    expect(annotationLink(annotation({}))).toBeNull();
  });

  it('opens the issue and conversation routes', () => {
    openAnnotationLink({ kind: 'issue', issueId: 'PAN-5448' });
    expect(window.location.pathname).toBe('/issues/PAN-5448');
    openAnnotationLink({ kind: 'conversation', name: '20261203-3743' });
    expect(window.location.pathname).toBe('/conv/20261203-3743');
  });
});

describe('highlightRow', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('reveals, scrolls to and flashes a present row', () => {
    const row = document.createElement('div');
    row.dataset['rowId'] = 'conversation:w2:p8';
    const scrollIntoView = vi.fn();
    row.scrollIntoView = scrollIntoView;
    document.body.appendChild(row);
    const revealed: string[] = [];
    const onReveal = (event: Event) => revealed.push((event as CustomEvent<{ rowId: string }>).detail.rowId);
    window.addEventListener(REVEAL_ROW_EVENT, onReveal);

    try {
      expect(highlightRow('conversation:w2:p8')).toBe(true);
    } finally {
      window.removeEventListener(REVEAL_ROW_EVENT, onReveal);
    }

    expect(revealed).toEqual(['conversation:w2:p8']);
    expect(scrollIntoView).toHaveBeenCalledWith(expect.objectContaining({ block: 'center' }));
    expect(row.classList.contains('anim-row-flash')).toBe(true);
  });

  it('returns false for a row that is not on the page', () => {
    expect(highlightRow('process:"gone"')).toBe(false);
  });
});

describe('Host processes row ids (PAN-5847)', () => {
  afterEach(() => {
    cleanup();
  });

  function hostProcess(id: string, pids: number[]): HostProcessResource {
    return {
      id,
      family: id,
      label: id,
      owner: { label: 'host' },
      pidCount: pids.length,
      pids,
      cpuPercent: 10,
      memoryBytes: 1024,
      peakCpuPercent: 10,
      peakMemoryBytes: 1024,
    };
  }

  it('gives every row process:<id> and highlightRow flashes it', () => {
    const { container } = render(createElement(HostProcessesSection, {
      processes: [hostProcess('chrome-headless', [11, 12]), hostProcess('java', [40])],
      filter: '',
      onFocusRow: () => undefined,
    }));
    const rows = Array.from(container.querySelectorAll<HTMLElement>('button[data-row-id]'));
    expect(rows.map((row) => row.dataset['rowId'])).toEqual(['process:chrome-headless', 'process:java']);
    for (const row of rows) row.scrollIntoView = vi.fn();

    expect(highlightRow('process:java')).toBe(true);
    expect(rows[1]!.classList.contains('anim-row-flash')).toBe(true);
    expect(rows[0]!.classList.contains('anim-row-flash')).toBe(false);
  });
});

describe('reveal listeners (PAN-5847)', () => {
  let consoleError: ReturnType<typeof vi.spyOn>;

  function fullIssue(issueId: string): HeldIssue {
    return {
      issueId,
      title: null,
      liveAgents: [],
      finishedCount: 0,
      finishedMemoryBytes: 0,
      paneCount: 1,
      stack: null,
      flyMachine: null,
      workspacePath: null,
      remoteAgents: [],
      memoryBytes: 0,
      usdPerHour: null,
    };
  }

  function reveal(rowId: string): boolean {
    let found = false;
    act(() => {
      found = highlightRow(rowId);
    });
    return found;
  }

  function stubScroll(): void {
    for (const element of Array.from(document.querySelectorAll<HTMLElement>('[data-row-id]'))) {
      element.scrollIntoView = vi.fn();
    }
  }

  beforeEach(() => {
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    HTMLElement.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    cleanup();
    // flushSync inside the listener must not warn (PRD 5.8 checkpoint).
    const flushSyncWarnings = consoleError.mock.calls.filter((args) => String(args[0]).includes('flushSync'));
    expect(flushSyncWarnings).toEqual([]);
    consoleError.mockRestore();
  });

  it('shows an issue row past the top 10 before highlighting it', () => {
    const issues = Array.from({ length: 11 }, (_, i) => fullIssue(`PAN-${i + 1}`));
    const { container } = render(createElement(HeldByIssueSection, {
      held: held({ issues, liveAgentCount: 0 }),
      filter: '',
    }));
    expect(container.querySelector('[data-row-id="issue:PAN-11"]')).toBeNull();

    expect(reveal('issue:PAN-11')).toBe(true);

    const row = container.querySelector<HTMLElement>('[data-row-id="issue:PAN-11"]');
    expect(row).not.toBeNull();
    expect(row!.classList.contains('anim-row-flash')).toBe(true);
  });

  it('opens a collapsed Finished group before highlighting its row', () => {
    const { container } = render(createElement(AgentGroupsSection, {
      held: held({ finished: [agent({ agentId: 'agent-pan-2', paneId: 'w4:p2', issueId: 'PAN-2' })] }),
      filter: '',
      now: Date.parse('2026-12-03T12:00:00.000Z'),
    }));
    const toggle = container.querySelector<HTMLElement>('[aria-label="Finished"] button[aria-expanded]')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');

    expect(reveal('finished:w4:p2')).toBe(true);

    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('[data-row-id="finished:w4:p2"]')!.classList.contains('anim-row-flash')).toBe(true);
  });

  it('shows a conversation row past the top 10 of an open group', () => {
    const conversations = Array.from({ length: 12 }, (_, i) => agent({ agentId: `conv-${i}`, paneId: `w${i}:p1` }));
    const { container } = render(createElement(AgentGroupsSection, {
      held: held({ conversations }),
      filter: '',
      now: Date.parse('2026-12-03T12:00:00.000Z'),
    }));
    stubScroll();

    expect(reveal('conversation:w11:p1')).toBe(true);
    expect(container.querySelector('[data-row-id="conversation:w11:p1"]')).not.toBeNull();
  });

  it('a row id no section holds returns false and opens nothing', () => {
    const { container } = render(createElement(AgentGroupsSection, {
      held: held({ finished: [agent({ agentId: 'agent-pan-2', paneId: 'w4:p2' })] }),
      filter: '',
      now: Date.parse('2026-12-03T12:00:00.000Z'),
    }));

    expect(reveal('finished:w9:p9')).toBe(false);

    expect(container.querySelector('[aria-label="Finished"] button[aria-expanded]')!.getAttribute('aria-expanded')).toBe('false');
  });
});
