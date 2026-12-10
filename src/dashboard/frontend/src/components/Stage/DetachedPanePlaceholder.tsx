import { ExternalLink } from 'lucide-react'
import styles from './stage.module.css'

/** The body of a tab whose pane is open in its own window (PAN-6387 D3). */
export function DetachedPanePlaceholder({ label, onReturn }: { label: string; onReturn: () => void }) {
  return (
    <div className={styles.placeholder} data-testid="detached-pane-placeholder">
      <div className={styles.placeholderTitle}>
        <ExternalLink size={14} className="mr-1.5 inline-block align-[-2px]" aria-hidden />
        {label} is open in another window
      </div>
      <div className={styles.placeholderHint}>Close that window to bring the tab back here.</div>
      <button type="button" className="mt-3 rounded-md border border-border px-3 py-1 text-xs hover:bg-muted" onClick={onReturn}>
        Return to dashboard
      </button>
    </div>
  )
}
