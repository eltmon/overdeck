/**
 * The Antigravity composer chip: names the credential method a conversation's last launch
 * resolved, including an automatic-mode fallback and a keyring warning (PAN-6468 D12).
 */
import { type JSX } from 'react';
import { useQuery } from '@tanstack/react-query';
import { settingsPathText } from '@overdeck/contracts';

import { ModelPicker, type HarnessChipDetail, type ModelPickerProps } from './ModelPicker';

export type { HarnessChipDetail };

// The frontend does not import src/lib: mirror the route's body type here.
export interface AntigravityLaunchCredential {
  method: 'google-sign-in' | 'gemini-api-key' | 'agent-platform';
  fallback: { reason: 'not-signed-in' | 'keyring-unavailable' } | null;
  resolvedAt: string;
}

const METHOD_TEXT: Record<AntigravityLaunchCredential['method'], string> = {
  'google-sign-in': 'Google sign-in',
  'gemini-api-key': 'API key',
  'agent-platform': 'Agent Platform',
};

const FALLBACK_METHOD_LABEL: Record<'gemini-api-key' | 'agent-platform', string> = {
  'gemini-api-key': 'the Gemini API key',
  'agent-platform': 'Agent Platform',
};

/** `antigravityChipDetail` strings are exact (PAN-6468 WI-11). */
export function antigravityChipDetail(credential: AntigravityLaunchCredential | null): HarnessChipDetail | null {
  if (!credential) return null;
  const text = METHOD_TEXT[credential.method];
  if (credential.method === 'google-sign-in' || !credential.fallback) {
    const title = credential.method === 'google-sign-in'
      ? "This conversation runs on agy's Google sign-in (Google AI plan quota)."
      : credential.method === 'gemini-api-key'
        ? `This conversation uses the Gemini API key, billed per token (${settingsPathText('provider-google-credential')}).`
        : 'This conversation uses Agent Platform credentials.';
    return { text, title, warning: false };
  }
  const label = FALLBACK_METHOD_LABEL[credential.method];
  if (credential.fallback.reason === 'not-signed-in') {
    return {
      text,
      title: `Automatic mode: agy was not signed in with Google when this conversation launched, so it uses ${label}, billed per token.`,
      warning: false,
    };
  }
  return {
    text,
    title: `Automatic mode: agy could not reach the system keyring when this conversation launched, so it uses ${label}, billed per token. It returns to Google sign-in after a relaunch once agy can read its sign-in again.`,
    warning: true,
  };
}

async function fetchAntigravityLaunchCredential(agentKey: string): Promise<AntigravityLaunchCredential | null> {
  const response = await fetch(`/api/agents/${encodeURIComponent(agentKey)}/antigravity-credential`);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Antigravity launch credential request failed (${response.status})`);
  return (await response.json()) as AntigravityLaunchCredential;
}

/** `sessionAlive` in the key: once the host writes the record after a launch, this refetches. */
export function useAntigravityLaunchCredential(agentKey: string, sessionAlive: boolean) {
  return useQuery<AntigravityLaunchCredential | null>({
    queryKey: ['antigravity-launch-credential', agentKey, sessionAlive],
    queryFn: () => fetchAntigravityLaunchCredential(agentKey),
    refetchInterval: 60_000,
  });
}

/** ModelPicker plus the launch-method chip; rendered only for the antigravity harness, so other harnesses never mount a query. */
export function AntigravityModelPicker(props: ModelPickerProps & { agentKey: string; sessionAlive: boolean }): JSX.Element {
  const { agentKey, sessionAlive, ...pickerProps } = props;
  const { data } = useAntigravityLaunchCredential(agentKey, sessionAlive);
  return <ModelPicker {...pickerProps} harnessDetail={antigravityChipDetail(data ?? null)} />;
}
