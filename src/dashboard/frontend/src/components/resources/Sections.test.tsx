import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { CoreServicesSection } from './CoreServicesSection';
import { HeldByIssueSection } from './HeldByIssueSection';
import { HostProcessesSection } from './HostProcessesSection';
import type { CoreServiceResource, HeldResources, HostProcessResource } from '../../types';

describe('Machine Room sections', () => {
  it('renders core services and expands support fleet members', () => {
    render(<CoreServicesSection services={coreServicesFixture()} filter="" onFocusRow={() => undefined} />);

    expect(screen.getByText('event-loop p99 42ms')).toBeTruthy();
    expect(screen.getByText('tick age 90s')).toBeTruthy();
    fireEvent.click(screen.getByText('Support fleet'));
    expect(screen.getByText('traefik')).toBeTruthy();
    expect(screen.getByText('pty-supervisor')).toBeTruthy();
  });

  it('renders retained host process rows dimmed with peak and caused-spike note', () => {
    render(<HostProcessesSection processes={[processFixture()]} filter="" onFocusRow={() => undefined} />);

    expect(screen.getByText('0% now · 160% peak')).toBeTruthy();
    expect(screen.getByText('caused spike: Load 45')).toBeTruthy();
  });

  it('renders section labels in the body sans face, not a mono face (PAN-5929)', () => {
    render(<HeldByIssueSection held={heldFixture()} filter="" />);
    render(<CoreServicesSection services={coreServicesFixture()} filter="" onFocusRow={() => undefined} />);

    const heldHeaderRow = screen.getByRole('columnheader', { name: 'Issue' }).parentElement;
    const coreServicesHeading = screen.getByText('Core services · 3');

    expect(heldHeaderRow).not.toHaveClass('font-mono-ui');
    expect(heldHeaderRow?.className).not.toContain('DM_Mono');
    expect(coreServicesHeading).not.toHaveClass('font-mono-ui');
    expect(coreServicesHeading.className).not.toContain('DM_Mono');
    expect(screen.getByRole('button', { name: 'PAN-2464' })).toHaveClass('font-mono-ui');
  });
});

function coreServicesFixture(): CoreServiceResource[] {
  return [
    { id: 'dashboard', label: 'Dashboard server', status: 'running', cpuPercent: 1, memoryBytes: 1, memberCount: 1, eventLoopP99Ms: 42 },
    { id: 'deacon', label: 'Deacon', status: 'running', cpuPercent: 0, memoryBytes: 0, memberCount: 1, lastTickAgeSeconds: 90 },
    { id: 'support-fleet', label: 'Support fleet', status: 'running', cpuPercent: 2, memoryBytes: 2, memberCount: 2, members: ['traefik', 'pty-supervisor'] },
  ];
}

function processFixture(): HostProcessResource {
  return {
    id: 'vitest:agent-pan-2464',
    family: 'vitest workers',
    label: 'vitest workers',
    owner: { label: 'spawned by agent-pan-2464', agentId: 'agent-pan-2464' },
    pidCount: 4,
    cpuPercent: 0,
    memoryBytes: 0,
    peakCpuPercent: 160,
    peakMemoryBytes: 2 * 1024 ** 3,
    retainedUntil: '2026-07-07T13:00:00.000Z',
    note: 'caused spike: Load 45',
  };
}

function heldFixture(): HeldResources {
  return {
    issues: [{
      issueId: 'PAN-2464',
      title: null,
      liveAgents: [],
      finishedCount: 0,
      finishedMemoryBytes: 0,
      paneCount: 0,
      stack: null,
      flyMachine: null,
      workspacePath: null,
      remoteAgents: [],
      memoryBytes: 0,
      usdPerHour: null,
    }],
    conversations: [],
    finished: [],
    unmanagedPanes: [],
    liveAgentCount: 0,
  };
}
