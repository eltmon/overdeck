import { createElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { HarnessAutoUpdateFailure, HarnessAutoUpdateSnapshot } from '@overdeck/contracts';
import { HARNESS_AUTO_UPDATE_QUERY_KEY } from '../../../../lib/harnessAutoUpdate';
import { HarnessesSection } from '../HarnessesSection';
import type { SettingsConfig } from '../../types';

function settings(harnesses?: SettingsConfig['harnesses']): SettingsConfig {
  return {
    models: {
      providers: {
        anthropic: true,
        openai: false,
        google: false,
        minimax: false,
        zai: false,
        kimi: false,
        mimo: false,
        openrouter: false,
        nous: false,
        dashscope: false,
      },
    },
    api_keys: {},
    ...(harnesses ? { harnesses } : {}),
  };
}

function renderWithHarnessAutoUpdate(
  formData: SettingsConfig,
  onSettingsChange: (next: SettingsConfig, opts?: { debounce?: boolean }) => void,
  snapshot: HarnessAutoUpdateSnapshot | null = null,
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  queryClient.setQueryData(HARNESS_AUTO_UPDATE_QUERY_KEY, snapshot);
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: queryClient }, children);
  return render(<HarnessesSection formData={formData} onSettingsChange={onSettingsChange} />, { wrapper });
}

const TEMPORARY_FAILURE: HarnessAutoUpdateFailure = {
  binary: 'opencode',
  label: 'OpenCode',
  error: 'StatusCode: non 2xx status code (403 GET https://api.github.com/repos/anomalyco/opencode/releases/latest)',
  cause: 'temporary',
  blocksModel: null,
  command: 'opencode upgrade',
  failedAt: '2026-12-19T12:01:00.000Z',
};

function harnessSnapshot(failedUpdates: HarnessAutoUpdateSnapshot['failedUpdates']): HarnessAutoUpdateSnapshot {
  return {
    enabled: true,
    running: false,
    lastRunAt: '2026-12-19T12:02:00.000Z',
    nextRunAt: '2026-12-20T12:02:00.000Z',
    failures: failedUpdates.filter((f) => f.cause === 'operator' || f.blocksModel !== null),
    failedUpdates,
  };
}

describe('HarnessesSection (PAN-5108)', () => {
  it('shows the switch on when the harnesses block is absent', () => {
    renderWithHarnessAutoUpdate(settings(), vi.fn());

    expect(screen.getByText('Keep coding-agent CLIs up to date automatically')).toBeInTheDocument();
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
  });

  it('says that a launch updates a CLI too old for its model (PAN-6891)', () => {
    const { container } = renderWithHarnessAutoUpdate(settings(), vi.fn());

    expect(container).toHaveTextContent('and at launch when a model needs a newer version.');
    expect(container).not.toHaveTextContent('npm-installed');
  });

  it('shows the switch off when auto_update is false', () => {
    renderWithHarnessAutoUpdate(settings({ auto_update: false }), vi.fn());

    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
  });

  it('saves auto_update: false through the settings autosave callback', () => {
    const onSettingsChange = vi.fn();
    renderWithHarnessAutoUpdate(settings(), onSettingsChange);

    fireEvent.click(screen.getByRole('switch'));

    expect(onSettingsChange).toHaveBeenCalledTimes(1);
    expect(onSettingsChange.mock.calls[0][0].harnesses).toEqual({ auto_update: false });
  });
});

describe('HarnessUpdateFailures under Coding Agents (PAN-6906)', () => {
  it('shows a temporary failure with its error, retry sentence and command', () => {
    renderWithHarnessAutoUpdate(settings(), vi.fn(), harnessSnapshot([TEMPORARY_FAILURE]));

    const list = screen.getByTestId('harness-update-failures');
    expect(list).toHaveTextContent('OpenCode update failed');
    expect(list).toHaveTextContent(TEMPORARY_FAILURE.error);
    expect(list).toHaveTextContent('Overdeck retries within the hour.');
    expect(list).toHaveTextContent(TEMPORARY_FAILURE.command);
  });

  it('shows no list when there is no failed update', () => {
    renderWithHarnessAutoUpdate(settings(), vi.fn(), harnessSnapshot([]));

    expect(screen.queryByTestId('harness-update-failures')).toBeNull();
  });

  it('shows no list for an older server response with no failedUpdates field', () => {
    renderWithHarnessAutoUpdate(settings(), vi.fn(), { enabled: true, running: false, lastRunAt: null, nextRunAt: null, failures: [] } as unknown as HarnessAutoUpdateSnapshot);

    expect(screen.queryByTestId('harness-update-failures')).toBeNull();
  });
});
