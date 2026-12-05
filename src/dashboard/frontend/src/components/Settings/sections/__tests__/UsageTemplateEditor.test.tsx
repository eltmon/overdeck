import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useDashboardStore } from '../../../../lib/store';
import { PLAN_USAGE_PREFS_KEY } from '../../../plan-usage/usePlanUsagePrefs';
import { NOW, mixedSnapshot } from '../../../plan-usage/__tests__/fixtures';
import { UsageTemplateEditor } from '../UsageTemplateEditor';

// PAN-6055 WI-22: the chip text template editor.

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  useDashboardStore.setState({ planUsage: mixedSnapshot() });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  window.localStorage.removeItem(PLAN_USAGE_PREFS_KEY);
  useDashboardStore.setState({ planUsage: null });
});

function storedTemplate(): unknown {
  return JSON.parse(window.localStorage.getItem(PLAN_USAGE_PREFS_KEY) ?? '{}').template;
}

describe('UsageTemplateEditor', () => {
  it('updates the preview and the pref as the template is typed, and Reset clears it', () => {
    render(<UsageTemplateEditor />);
    expect(screen.getByTestId('usage-template-preview').textContent).toBe('built-in chip');
    fireEvent.change(screen.getByLabelText('Chip text'), { target: { value: '{provider} {5h}' } });
    expect(screen.getByTestId('usage-template-preview').textContent).toBe('Claude 42%');
    expect(storedTemplate()).toBe('{provider} {5h}');
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    expect(storedTemplate()).toBe('');
    expect((screen.getByLabelText('Chip text') as HTMLInputElement).value).toBe('');
  });

  it('previews a sample Claude reading when nothing reports usage', () => {
    useDashboardStore.setState({ planUsage: null });
    render(<UsageTemplateEditor />);
    fireEvent.change(screen.getByLabelText('Chip text'), { target: { value: '{provider} {plan}[ {fable}]' } });
    expect(screen.getByTestId('usage-template-preview').textContent).toBe('Claude Max 20x 7%');
  });
});
