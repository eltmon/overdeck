/** PAN-7826 WI-6: `pan` adds the address of a setting, for a person at a terminal only. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildDoctorJsonReport, printDoctorTextReport } from '../../../src/cli/commands/doctor-report.js';
import { withSettingsAddress } from '../../../src/cli/settings-links.js';

vi.mock('../../../src/lib/cloister/patrol-budget.js', () => ({ listPatrolBudgetRows: () => [] }));

const TERMINAL = { isTTY: true };
const URL_BASE = 'http://localhost:3011';
const CHECK = { name: 'Jira', status: 'warn' as const, message: 'Not connected', fix: 'Choose Connect Jira under Settings → Tracker Keys.' };

describe('withSettingsAddress (PAN-7826)', () => {
  it('adds the address on a terminal', () => {
    expect(withSettingsAddress('Allow it in Settings → Usage, or open Settings → Providers → OpenAI.', TERMINAL, URL_BASE)).toBe(
      'Allow it in Settings → Usage (http://localhost:3011/settings#usage), or open Settings → Providers → OpenAI (http://localhost:3011/settings#provider-openai).',
    );
    expect(withSettingsAddress('Open Settings → Nope or System Settings → Network.', TERMINAL, URL_BASE)).toBe('Open Settings → Nope or System Settings → Network.');
  });

  it('adds nothing without a terminal', () => {
    for (const stream of [{}, { isTTY: false }]) {
      expect(withSettingsAddress('Allow it in Settings → Usage', stream, URL_BASE)).toBe('Allow it in Settings → Usage');
    }
  });
});

describe('pan doctor (PAN-7826)', () => {
  const wasTerminal = process.stdout.isTTY;
  let printed: string[];
  beforeEach(() => {
    printed = [];
    vi.stubEnv('OVERDECK_DASHBOARD_URL', URL_BASE);
    vi.spyOn(console, 'log').mockImplementation((line: string) => { printed.push(line); });
  });
  afterEach(() => {
    process.stdout.isTTY = wasTerminal;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('prints the address in its text on a terminal, and nowhere else', () => {
    process.stdout.isTTY = true;
    printDoctorTextReport([CHECK], { strict: false });
    expect(printed.join('\n')).toContain('Settings → Tracker Keys (http://localhost:3011/settings#tracker-keys).');
    expect(buildDoctorJsonReport([CHECK], { strict: false, patrolBudgets: [], now: new Date(0) }).checks[0]!.fix).toBe(CHECK.fix);

    printed = [];
    process.stdout.isTTY = false;
    printDoctorTextReport([CHECK], { strict: false });
    expect(printed.join('\n')).toContain('Settings → Tracker Keys.');
    expect(printed.join('\n')).not.toContain('localhost');
  });
});
