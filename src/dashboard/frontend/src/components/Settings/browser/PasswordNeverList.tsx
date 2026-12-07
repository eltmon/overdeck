// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/renderer/src/components/settings/browser/passwords/BrowserPasswordNeverList.tsx @ 4fca6c96e54d443511c4e71eb85c4fb7f1fe2ff7
//
// PAN-6046: structure only.
/**
 * The never-save list (PAN-6046 PRD WI-20, D-17a, FR-2): sites where "Never" was chosen in the save
 * prompt. Remove lets Overdeck offer to save passwords there again.
 */
import { useRemoveNeverOrigin } from '../../../lib/browserPasswordsApi'

const BUTTON = 'rounded-md px-1.5 py-0.5 text-xs text-foreground hover:bg-muted disabled:opacity-50'

export function PasswordNeverList({ profileId, origins }: { readonly profileId: string; readonly origins: readonly string[] }) {
  const remove = useRemoveNeverOrigin(profileId)
  return (
    <div className="py-2">
      <span className="text-sm font-medium text-foreground">Never saved</span>
      {origins.length === 0 ? (
        <p className="text-xs text-muted-foreground mt-0.5">Sites where you chose Never appear here.</p>
      ) : (
        <ul className="mt-1" aria-label="Sites never saved">
          {origins.map((origin) => (
            <li key={origin} className="flex items-center justify-between gap-3 py-1 text-xs">
              <span className="font-mono-ui text-foreground">{origin}</span>
              <button type="button" className={BUTTON} aria-label={`Remove ${origin}`} disabled={remove.isPending} onClick={() => remove.mutate(origin)}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      {remove.error && <p className="text-xs text-destructive">{remove.error.message}</p>}
    </div>
  )
}
