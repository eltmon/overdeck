import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GitHubLooks, GitHubStartReport } from '@overdeck/contracts';
import type { SettingsConfig } from '../../types';
import { SETTINGS_NAV_ITEMS } from '../../settingsPageConstants';
import { NetworkSection } from '../NetworkSection';

const status = vi.hoisted(() => ({ current: undefined as { dataMode: { low: boolean; reason: string | null }; gitHubStart?: GitHubStartReport | null; gitHubHour?: GitHubLooks | null } | undefined }));
vi.mock('../../../../lib/networkStatus', async (original) => ({ ...await original<object>(), useNetworkStatus: () => status.current }));
afterEach(() => { status.current = undefined; });

const settings = (network?: SettingsConfig['network']) => ({ api_keys: {}, ...(network ? { network } : {}) }) as unknown as SettingsConfig;

describe('NetworkSection (PAN-7396)', () => {
  it('shows full speed until something else is chosen, and says what each choice does', () => {
    const view = render(<NetworkSection formData={settings()} onSettingsChange={vi.fn()} />);
    expect(screen.getByRole('combobox', { name: 'Save data' })).toHaveValue('normal');
    expect(screen.getByText('Full speed on every connection, hotspots too.')).toBeInTheDocument();
    view.rerender(<NetworkSection formData={settings({ data_mode: 'auto' })} onSettingsChange={vi.fn()} />);
    expect(screen.getByText(/Saves data on an iPhone hotspot/)).toBeInTheDocument();
    view.rerender(<NetworkSection formData={settings({ data_mode: 'low' })} onSettingsChange={vi.fn()} />);
    expect(screen.getByRole('combobox')).toHaveValue('low');
    expect(screen.getByText('Saves data on every connection.')).toBeInTheDocument();
  });

  it('saves the choice and keeps the other settings', () => {
    const save = vi.fn();
    render(<NetworkSection formData={settings()} onSettingsChange={save} />);
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'auto' } });
    expect(save).toHaveBeenCalledWith({ api_keys: {}, network: { data_mode: 'auto' } });
  });

  it('says whether data is saved now, and nothing while that is not known', () => {
    const view = render(<NetworkSection formData={settings()} onSettingsChange={vi.fn()} />);
    expect(screen.queryByTestId('network-data-mode-now')).toBeNull();
    status.current = { dataMode: { low: true, reason: 'iPhone hotspot' } };
    view.rerender(<NetworkSection formData={settings()} onSettingsChange={vi.fn()} />);
    expect(screen.getByTestId('network-data-mode-now')).toHaveTextContent('Saving data now: iPhone hotspot.');
  });

  describe('whether a look had to wait (PAN-7648)', () => {
    const startedAt = new Date().setHours(0, 0, 0, 0);
    const row = { caller: 'pr-facts', from: 'server' as const, wanted: 214, refused: 0, longestGapMs: 0 };
    const looks = (over: Partial<GitHubLooks> = {}): GitHubLooks => ({
      startedAt, endedAt: startedAt + 3_600_000, wanted: 214, made: 214, refused: 0, longestGapMs: 0, longestGapCaller: null, callers: [row], ...over,
    });
    const waited = (seconds: number) => looks({ refused: 2, longestGapMs: seconds * 1_000, longestGapCaller: 'pr-facts', callers: [{ ...row, refused: 2, longestGapMs: seconds * 1_000 }] });
    const show = (hour: GitHubLooks | null, enforced = true, startLooks?: GitHubLooks) => {
      const gitHubStart: GitHubStartReport = {
        startedAt, endedAt: startedAt + 300_000, limit: 20, enforced, automatic: 16, work: 0, writes: 0, deliberate: 0, connections: 10,
        refused: 0, outsideDoor: 0, otherCommands: 0, estimated: false, callers: [], ...(startLooks ? { looks: startLooks } : {}),
      };
      status.current = { dataMode: { low: false, reason: null }, gitHubStart, gitHubHour: hour };
      render(<NetworkSection formData={settings()} onSettingsChange={vi.fn()} />);
    };

    it('says that none had to wait, for the hour and for the start', () => {
      show(looks(), true, looks({ wanted: 16 }));
      expect(screen.getByTestId('network-github-hour')).toHaveTextContent(/^The hour from .*: 214 looks at GitHub\. None had to wait\.$/);
      expect(screen.getByTestId('network-github-start')).toHaveTextContent('None had to wait.');
      expect(screen.queryByTestId('network-github-late')).toBeNull();
    });

    it('a short wait is said, and is not amber', () => {
      show(waited(12));
      expect(screen.getByTestId('network-github-hour')).toHaveTextContent('2 had to wait, 12 seconds at most.');
      expect(screen.queryByTestId('network-github-late')).toBeNull();
    });

    it('more than a minute is amber, and names what was missing', () => {
      show(waited(130));
      expect(screen.getByTestId('network-github-late')).toHaveTextContent('What is known of pull requests was missing for 2 minutes.');
      expect(screen.getByTestId('network-github-late')).toHaveClass('text-warning-foreground');
    });

    it('has words for a merge, and shows no internal name for a caller without words (PAN-7653)', () => {
      const late = (caller: string) => ({ ...row, caller, refused: 1, longestGapMs: 90_000 });
      show(looks({ refused: 2, longestGapMs: 90_000, callers: [late('merge'), late('app-rest')] as GitHubLooks['callers'] }));
      expect(screen.getByTestId('network-github-late')).toHaveTextContent('What a merge looks for was missing for 90 seconds. Something in the background was missing for 90 seconds.');
    });

    it('while the limit only counts, it says what would have been', () => {
      show(waited(61), false);
      expect(screen.getByTestId('network-github-hour')).toHaveTextContent('2 would have had to wait for the limit, which only counts so far, 61 seconds at most. What is known of pull requests would have been missing for 61 seconds.');
    });

    it('an older server says nothing of it', () => {
      show(null);
      expect(screen.queryByTestId('network-github-hour')).toBeNull();
      expect(screen.getByTestId('network-github-start')).not.toHaveTextContent('wait');
    });
  });

  it('shows the last start by part of Overdeck, and nothing without a report (PAN-7438)', () => {
    const dataMode = { low: false, reason: null };
    const startedAt = new Date().setHours(0, 0, 0, 0);
    const start: GitHubStartReport = {
      startedAt, endedAt: startedAt + 300_000, limit: 20, enforced: false, automatic: 18, work: 48, writes: 12, deliberate: 12, connections: 178,
      refused: 430, outsideDoor: 0, otherCommands: 3, estimated: false,
      callers: [
        { caller: 'close-out', from: 'deacon', automatic: 7, work: 20, writes: 3, deliberate: 0, connections: 60, refused: 150 },
        { caller: 'pr-facts', from: 'server', automatic: 9, work: 0, writes: 0, deliberate: 12, connections: 9, refused: 70 },
      ],
    };
    status.current = { dataMode };
    const view = render(<NetworkSection formData={settings()} onSettingsChange={vi.fn()} />);
    const show = (gitHubStart: GitHubStartReport | null) => {
      status.current = { dataMode, gitHubStart };
      view.rerender(<NetworkSection formData={settings()} onSettingsChange={vi.fn()} />);
    };
    expect(screen.queryByTestId('network-github-start')).toBeNull();
    show(null);
    expect(screen.queryByTestId('network-github-start')).toBeNull();

    show(start);
    expect(screen.getByTestId('network-github-start')).toHaveTextContent(
      /Last start, .*: 18 looks at GitHub \(goal: at most 20\) and 60 requests for work such as reviews and merges, in 5 minutes and over 178 connections\. 12 more were for what you or an agent did\./,
    );
    expect(screen.getByText('By part of Overdeck')).toBeInTheDocument();
    expect(screen.getAllByRole('row', { hidden: true }).map((row) => row.textContent)).toEqual([
      'PartProcessLooksWorkYou or an agentConnections', 'close-outDeacon723060', 'pr-factsServer90129',
    ]);

    show({ ...start, endedAt: null, automatic: 1, work: 0, writes: 1, connections: 1, deliberate: 0, callers: [] });
    expect(screen.getByTestId('network-github-start')).toHaveTextContent('This start so far: 1 look at GitHub (goal: at most 20) and 1 request for work such as reviews and merges, over 1 connection.');

    // An older server counts both together, and no goal holds for that (PAN-7520).
    show({ ...start, automatic: 452, work: undefined });
    expect(screen.getByTestId('network-github-start')).toHaveTextContent(/: 452 automatic requests to GitHub, in 5 minutes and over 178 connections\./);
    expect(screen.queryByText(/goal/)).toBeNull();
    show({ ...start, callers: [] });
    expect(screen.queryByText('By part of Overdeck')).toBeNull();
  });

  it('has an entry in the navigation', () => {
    expect(SETTINGS_NAV_ITEMS.some(({ id }) => id === 'network')).toBe(true);
  });
});
