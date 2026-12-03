import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { VitalsStrip } from './VitalsStrip';
import type { HostVitalsSnapshot } from '../../types';

describe('VitalsStrip agents cell (PAN-5843)', () => {
  it('renders the live count as the value and the working/blocked/idle/finished breakdown as the sub-line', () => {
    render(<VitalsStrip hostVitals={hostVitalsFixture()} />);

    expect(screen.getByText('8')).toBeTruthy();
    expect(screen.getByText('2 working · 1 blocked · 2 idle · 3 finished')).toBeTruthy();
  });
});

function hostVitalsFixture(): HostVitalsSnapshot {
  return {
    stale: false,
    cpu: { percent: 10, load: [0.5, 0.4, 0.3], spark: [10] },
    mem: { usedBytes: 1, availableBytes: 1, swapUsedBytes: 0, swapTotalBytes: 0 },
    disk: { usedBytes: 1, freeBytes: 1, reclaimableBytes: 0 },
    docker: { containers: 0, running: 0, stacks: 0, networks: 0, networkPool: { used: 0, total: 31 }, stale: false },
    agents: {
      live: 8,
      working: 2,
      blocked: 1,
      idle: 2,
      finished: 3,
      burnUsdPerHour: 0,
      hypotheticalUsdPerHour: 0,
      totalUsd: 0,
    },
  };
}
