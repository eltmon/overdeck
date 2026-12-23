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

describe('VitalsStrip CPU cell (PAN-5843)', () => {
  it('renders all three load entries, formatted to 2 decimals', () => {
    render(<VitalsStrip hostVitals={hostVitalsFixture({ cpu: { percent: 10, load: [4.03, 9.85, 13.5], spark: [10] } })} />);

    expect(screen.getByText('load 4.03 / 9.85 / 13.50')).toBeTruthy();
  });

  it('renders a dash for a null load entry', () => {
    render(<VitalsStrip hostVitals={hostVitalsFixture({ cpu: { percent: 10, load: [4.03, null, null], spark: [10] } })} />);

    expect(screen.getByText('load 4.03 / — / —')).toBeTruthy();
  });

  it('renders a dash, never "null%", for a null CPU percent', () => {
    render(<VitalsStrip hostVitals={hostVitalsFixture({ cpu: { percent: null, load: [null, null, null], spark: [] } })} />);

    expect(screen.getByText('—')).toBeTruthy();
    expect(screen.queryByText('null%')).toBeNull();
  });
});

describe('VitalsStrip memory cell (PAN-7076)', () => {
  it('says unknown, never 0, when the host gave no usable reading', () => {
    render(<VitalsStrip hostVitals={hostVitalsFixture({ mem: { usedBytes: null, availableBytes: null, swapUsedBytes: 0, swapTotalBytes: 0 } })} />);

    expect(screen.getByText('unknown')).toBeTruthy();
    expect(screen.getByText('—')).toBeTruthy();
  });
});

function hostVitalsFixture(overrides: Partial<HostVitalsSnapshot> = {}): HostVitalsSnapshot {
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
    ...overrides,
  };
}
