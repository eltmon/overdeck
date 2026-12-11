// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/renderer/src/components/settings/browser/passwords/BrowserPasswordImportMenu.tsx @ 4fca6c96e54d443511c4e71eb85c4fb7f1fe2ff7
// upstream: src/renderer/src/components/settings/browser/passwords/browser-password-import-toast.ts @ 4fca6c96e54d443511c4e71eb85c4fb7f1fe2ff7
//
// PAN-6046: structure only: server-side browser list; CSV text upload.
/**
 * Importing saved passwords (PAN-6046 PRD WI-21, D-11, D-17b, §5.11). "Import from a browser…"
 * opens a menu of the Chromium-family browsers on the server's machine and their profiles that
 * have saved logins (Chrome, Edge, Brave, Vivaldi, Opera, Arc, Helium and Comet use one format);
 * "Import a CSV file" reads a file from this device and uploads its text. Either reports the
 * counts in a toast; nothing an import returns carries a password.
 */
import { useRef, useState } from 'react'
import { toast } from 'sonner'
import type { BrowserPasswordImportSummary } from '@overdeck/contracts'

import { useImportBrowserPasswords, useImportCsvPasswords, usePasswordImportSources } from '../../../lib/browserPasswordsApi'

const BUTTON = 'rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-muted disabled:opacity-50'

/** §5.11: the summary toast. */
export function importSummaryMessage(summary: BrowserPasswordImportSummary): string {
  return [
    `Imported ${summary.imported} passwords.`,
    summary.duplicates > 0 ? `${summary.duplicates} were already saved.` : null,
    summary.conflicts > 0 ? `${summary.conflicts} kept the saved password.` : null,
    summary.invalid > 0 ? `${summary.invalid} were skipped.` : null,
    summary.undecryptable > 0 ? `${summary.undecryptable} could not be decrypted (export a CSV from that browser instead).` : null,
  ]
    .filter((line): line is string => line !== null)
    .join(' ')
}

export function PasswordImportMenu({ profileId }: { readonly profileId: string }) {
  const [open, setOpen] = useState(false)
  const fileRef = useRef<HTMLInputElement | null>(null)
  const sources = usePasswordImportSources(open)
  const fromBrowser = useImportBrowserPasswords(profileId)
  const fromCsv = useImportCsvPasswords(profileId)
  const busy = fromBrowser.isPending || fromCsv.isPending
  const report = {
    onSuccess: ({ summary }: { summary: BrowserPasswordImportSummary }) => toast.success(importSummaryMessage(summary)),
    onError: (error: Error) => toast.error(error.message),
  }

  const choose = (sourceId: string, profileDirectory: string) => {
    setOpen(false)
    fromBrowser.mutate({ sourceId, profileDirectory }, report)
  }

  const readFile = async (file: File | undefined) => {
    if (!file) return
    const text = await file.text()
    fromCsv.mutate({ fileName: file.name, text }, report)
    if (fileRef.current) fileRef.current.value = ''
  }

  const choices = (sources.data?.sources ?? []).flatMap((source) =>
    source.profiles.map((profile) => ({ key: `${source.sourceId}/${profile.directory}`, label: `${source.name} — ${profile.name}`, source, profile })),
  )

  return (
    <div className="relative flex flex-wrap gap-1.5 py-2">
      <button type="button" className={BUTTON} aria-haspopup="menu" aria-expanded={open} disabled={busy} onClick={() => setOpen((value) => !value)}>
        Import from a browser…
      </button>
      <button type="button" className={BUTTON} disabled={busy} onClick={() => fileRef.current?.click()}>
        Import a CSV file
      </button>
      <input
        ref={fileRef}
        type="file"
        accept=".csv,text/csv"
        className="hidden"
        aria-label="CSV file"
        onChange={(event) => void readFile(event.target.files?.[0])}
      />
      {open ? (
        <div role="menu" aria-label="Import from a browser" className="absolute left-0 top-full z-10 mt-1 min-w-64 rounded-md border border-border bg-popover p-1 shadow-md">
          {sources.isPending ? (
            <p className="px-2 py-1 text-xs text-muted-foreground">Looking for browsers…</p>
          ) : sources.error ? (
            <p className="px-2 py-1 text-xs text-destructive">{sources.error.message}</p>
          ) : choices.length === 0 ? (
            <p className="max-w-80 px-2 py-1 text-xs text-muted-foreground">
              No Chromium browsers with saved passwords were found on {sources.data?.machine ?? 'this machine'}. Export a CSV from your browser and use
              Import a CSV file.
            </p>
          ) : (
            choices.map((choice) => (
              <button
                key={choice.key}
                type="button"
                role="menuitem"
                className="block w-full rounded px-2 py-1 text-left text-xs text-foreground hover:bg-muted"
                onClick={() => choose(choice.source.sourceId, choice.profile.directory)}
              >
                {choice.label}
              </button>
            ))
          )}
        </div>
      ) : null}
    </div>
  )
}
