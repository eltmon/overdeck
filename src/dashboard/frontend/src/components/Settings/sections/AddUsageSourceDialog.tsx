/**
 * PAN-6055 (WI-24, FR-5): add a CLIProxy hub or an HTTP quota source.
 * Posts to `POST /api/plan-usage/sources`; a refused URL or a missing key
 * shows the server's message under the form and keeps the dialog open. The
 * key or token goes to the usage credential store and is never shown again.
 */
import type { PlanUsageSetup } from '@overdeck/contracts';
import { useState, type FormEvent } from 'react';

import { Modal } from '../../shared/Modal';
import formStyles from '../../shared/ModalForm.module.css';
import { addUsageSource } from './usageSetupApi';

export type UsageSourceKind = 'hub' | 'http';

const COPY = {
  hub: {
    title: 'Add a CLIProxy hub',
    body: 'Show the quota of every Codex, Claude, and Grok account the hub pools.',
    urlLabel: 'Hub URL',
    urlPlaceholder: 'https://hub.example.ts.net:8318',
    secretLabel: 'Management key',
    labelPlaceholder: 'Home hub',
    submit: 'Add hub',
  },
  http: {
    title: 'Add an HTTP quota source',
    body: 'Overdeck polls the URL and reads quota JSON (version: 1, accounts with windows).',
    urlLabel: 'Endpoint URL',
    urlPlaceholder: 'https://quota.example.dev/v1/limits',
    secretLabel: 'Bearer token (optional)',
    labelPlaceholder: 'Team quota',
    submit: 'Add source',
  },
} as const;

export function AddUsageSourceDialog({ kind, onClose, onSetup }: {
  kind: UsageSourceKind;
  onClose: () => void;
  onSetup: (setup: PlanUsageSetup) => void;
}) {
  const copy = COPY[kind];
  const [url, setUrl] = useState('');
  const [secret, setSecret] = useState('');
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    addUsageSource({
      kind,
      url: url.trim(),
      ...(secret.trim() ? { secret: secret.trim() } : {}),
      ...(label.trim() ? { label: label.trim() } : {}),
    }).then(
      (setup) => {
        onSetup(setup);
        onClose();
      },
      (err: Error) => {
        setBusy(false);
        setError(err.message);
      },
    );
  };

  return (
    <Modal
      title={copy.title}
      description={copy.body}
      size="narrow"
      onClose={onClose}
      dismissible={!busy}
      onSubmit={submit}
      pinned={error ? <p className={formStyles.error} role="alert">{error}</p> : undefined}
      footer={(
        <>
          <button type="button" className={formStyles.button} onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className={formStyles.primaryButton} disabled={busy || url.trim() === ''}>{copy.submit}</button>
        </>
      )}
    >
      <div className={formStyles.form}>
        <label className={formStyles.field}>
          <span className={formStyles.label}>{copy.urlLabel}</span>
          <input className={`${formStyles.input} ${formStyles.mono}`} value={url} placeholder={copy.urlPlaceholder} onChange={(event) => setUrl(event.target.value)} autoFocus />
        </label>
        <label className={formStyles.field}>
          <span className={formStyles.label}>{copy.secretLabel}</span>
          <input className={`${formStyles.input} ${formStyles.mono}`} type="password" autoComplete="off" value={secret} onChange={(event) => setSecret(event.target.value)} />
        </label>
        <label className={formStyles.field}>
          <span className={formStyles.label}>Label (optional)</span>
          <input className={formStyles.input} value={label} placeholder={copy.labelPlaceholder} onChange={(event) => setLabel(event.target.value)} />
        </label>
      </div>
    </Modal>
  );
}
