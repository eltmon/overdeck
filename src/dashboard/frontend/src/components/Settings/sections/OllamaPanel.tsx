/**
 * Settings → Providers → Ollama (PAN-8471): installs Ollama and downloads the models that the settings name.
 *
 * Two rows like those of Home, each with one button. The jobs run on the server
 * (`src/lib/setup-installer.ts`), which also decides which models are downloaded.
 */
import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { settingsPlaceLabel } from '@overdeck/contracts';

import { SIMPLE_STRINGS } from '../../../lib/simple/strings';
import { SetUpRow, type SetUpRowData } from '../../home/SetUpRow';
import { useSetupInstalls, type SetupInstallStatus } from '../../home/useSetupInstalls';
import { settingsPlaceProps } from '../settingsPlace';

/** Mirrors `OllamaSetup` in `src/lib/ollama-setup.ts`. */
export interface OllamaSetup {
  installed: boolean;
  downloadBytes: number | null;
  reachable: boolean;
  version: string | null;
  models: { tag: string; present: boolean }[];
}

const STATUS_KEY = ['ollama-setup'] as const;
/** The tag that the server downloads when the settings name none. */
const DEFAULT_TAG = 'gemma4:12b';
const DOWNLOAD_STRINGS = {
  ...SIMPLE_STRINGS.setup,
  setUp: 'Download',
  installing: 'Downloading…',
  installFailed: 'The download did not finish: ',
};

async function fetchOllamaSetup(): Promise<OllamaSetup> {
  const response = await fetch('/api/prereqs/ollama');
  if (!response.ok) throw new Error(`Overdeck could not check Ollama (HTTP ${response.status}).`);
  return response.json();
}

const sizeText = (bytes: number): string => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`);

function installRow({ installed, downloadBytes }: OllamaSetup): SetUpRowData {
  return {
    id: 'ollama',
    done: installed,
    label: 'Ollama runs models on this computer',
    note: `${downloadBytes === null ? '' : `${sizeText(downloadBytes)} download. `}No password needed.`,
    action: { kind: 'install', target: 'ollama', button: 'install' },
  };
}

function modelRow({ reachable, models }: OllamaSetup): SetUpRowData {
  const missing = models.filter(({ present }) => !present);
  const names = (missing.length > 0 ? missing : models).map(({ tag }) => tag);
  const notes = [
    ...(reachable ? [] : ['Ollama is not running. This starts it, and downloads only what is missing.']),
    ...(names.includes(DEFAULT_TAG) ? ["About 8 GB. For experiments: no local model has completed a work agent's task yet."] : []),
  ];
  return {
    id: 'ollama-model',
    done: missing.length === 0,
    label: missing.length === 0 ? `${names.join(', ')} ${names.length === 1 ? 'is' : 'are'} downloaded` : `Download ${names.join(', ')}`,
    note: notes.join(' '),
    action: { kind: 'install', target: 'ollama-model', button: 'setUp' },
  };
}

const endOf = (status: SetupInstallStatus | undefined): string =>
  (status?.job.state === 'succeeded' || status?.job.state === 'failed' ? status.job.finishedAt : '');

export function OllamaPanel() {
  const queryClient = useQueryClient();
  const { data: setup, error } = useQuery({ queryKey: STATUS_KEY, queryFn: fetchOllamaSetup, retry: false });

  // A job has ended, here or in another tab: read the status again.
  const { targets } = useSetupInstalls();
  const ended = endOf(targets?.ollama) + endOf(targets?.['ollama-model']);
  useEffect(() => {
    if (ended !== '') void queryClient.invalidateQueries({ queryKey: STATUS_KEY });
  }, [ended, queryClient]);

  return (
    <div {...settingsPlaceProps('ollama')} className="mt-6 scroll-mt-4">
      <h3 className="text-sm font-medium text-foreground">{settingsPlaceLabel('ollama')}</h3>
      <p className="mt-0.5 text-xs text-muted-foreground">
        Runs models on this computer, without an account.
      </p>
      {!setup && !error && <p className="mt-3 text-xs text-muted-foreground">Checking Ollama…</p>}
      {!setup && error && <p className="mt-3 text-xs text-warning-foreground">{error.message}</p>}
      {setup && <SetUpRow row={installRow(setup)} strings={SIMPLE_STRINGS.setup} />}
      {setup?.installed && <SetUpRow row={modelRow(setup)} strings={DOWNLOAD_STRINGS} />}
    </div>
  );
}
