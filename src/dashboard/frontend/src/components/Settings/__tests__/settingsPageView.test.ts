import { describe, expect, it } from 'vitest';
import { settingsPageView } from '../SettingsPage';

describe('settingsPageView (PAN-7000)', () => {
  it('returns loading while either query is loading', () => {
    expect(settingsPageView({ loading: true, hasFormData: true, hasVoiceFormData: true })).toBe('loading');
  });

  it('returns error when the settings form never loaded', () => {
    expect(settingsPageView({ loading: false, hasFormData: false, hasVoiceFormData: true })).toBe('error');
  });

  it('returns error when the voice form never loaded', () => {
    expect(settingsPageView({ loading: false, hasFormData: true, hasVoiceFormData: false })).toBe('error');
  });

  it('returns ready once both forms loaded, so a failed refetch keeps the page', () => {
    expect(settingsPageView({ loading: false, hasFormData: true, hasVoiceFormData: true })).toBe('ready');
  });
});
