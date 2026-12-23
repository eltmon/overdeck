/**
 * Code pane header (PAN-5187, FR-7; PAN-5290 FR-1…FR-3): a breadcrumb of the
 * root label and the path segments, Edit / Preview for markdown files and text
 * files a viewer can show (CSV, SVG), the File / Changes mode tabs, the
 * word-wrap toggle, Keep open for a preview tab, Copy link (the file's
 * portable code link, PAN-6657) and Reveal in files. A commit tab
 * (`atCommit`, PAN-6706) shows "At <short> · read-only" after the
 * breadcrumb instead. The sub-tab markup follows EditorPane.tsx.
 */
import { Fragment } from 'react'
import { ArrowLeft, ArrowRight, Link, LocateFixed } from 'lucide-react'
import { shortCommitId } from '@overdeck/contracts'
import styles from '../../Stage/stage.module.css'

export type CodePaneView = 'edit' | 'preview'

export function isMarkdownPath(path: string): boolean {
  return /\.(md|mdx|markdown)$/i.test(path)
}

const TOGGLE = 'rounded-md px-2 py-0.5 text-xs text-muted-foreground hover:text-foreground'
const TOGGLE_ON = 'bg-muted text-foreground'

export interface CodePaneHeaderProps {
  path: string
  /** The human name of the pane's root (useRootLabel), shown first in the breadcrumb. */
  rootLabel: string
  /** Show Edit / Preview; defaults to markdown files only. */
  previewable?: boolean
  view: CodePaneView
  /** The names of the two views, when they are not Edit and Preview (an xBRIEF plan: JSON and Plan). */
  viewLabels?: Record<CodePaneView, string>
  onView(view: CodePaneView): void
  wordWrap: 'on' | 'off'
  onToggleWrap(): void
  /** Absent until the Changes view is available for this pane. */
  changes?: boolean
  onToggleChanges?: () => void
  preview: boolean
  onKeepOpen(): void
  /** Copy the file's portable code link (PAN-6657); absent hides the button. */
  onCopyLink?: () => void
  /** Make this pane active and reveal its file in the dock's Files tab; absent outside a Stage. */
  onReveal?: () => void
  /** Back/Forward through the pages this tab navigated (PAN-6389); the buttons show only when one is possible. */
  history?: { canBack: boolean; canForward: boolean; onBack(): void; onForward(): void }
  /** The full commit id this tab is pinned to (PAN-6706); absent for the working-copy tab. */
  atCommit?: string
}

export function CodePaneHeader(props: CodePaneHeaderProps) {
  const { path, rootLabel, view, onView, wordWrap, onToggleWrap, changes, onToggleChanges, preview, onKeepOpen, onReveal } = props
  const markdown = props.previewable ?? isMarkdownPath(path)
  const segments = path.split('/').filter(Boolean)
  const fileName = segments.length > 0 ? segments[segments.length - 1] : undefined
  const leading = segments.slice(0, -1)
  return (
    <div className={`${styles.subTabs} items-center`} data-testid="code-pane-header">
      {props.history && (props.history.canBack || props.history.canForward) ? (
        <span className="flex shrink-0 items-center" data-testid="code-pane-history">
          <button type="button" aria-label="Back" title="Back" className={TOGGLE} disabled={!props.history.canBack} onClick={props.history.onBack}>
            <ArrowLeft size={13} aria-hidden />
          </button>
          <button type="button" aria-label="Forward" title="Forward" className={TOGGLE} disabled={!props.history.canForward} onClick={props.history.onForward}>
            <ArrowRight size={13} aria-hidden />
          </button>
        </span>
      ) : null}
      <span className="flex min-w-0 items-center overflow-hidden text-xs text-muted-foreground" title={path} data-testid="code-pane-breadcrumb">
        <span className="min-w-0 truncate" data-testid="code-pane-breadcrumb-lead">
          <span>{rootLabel}</span>
          {leading.map((segment, i) => (
            <Fragment key={i}>
              <span aria-hidden className="px-1">›</span>
              <span>{segment}</span>
            </Fragment>
          ))}
        </span>
        {fileName !== undefined && (
          <>
            <span aria-hidden className="shrink-0 px-1" data-testid="code-pane-breadcrumb-sep">›</span>
            <span className="max-w-full shrink-0 truncate text-foreground" data-testid="code-pane-breadcrumb-file">{fileName}</span>
          </>
        )}
      </span>
      {props.atCommit !== undefined ? (
        <span className="shrink-0 px-2 text-xs text-muted-foreground" title={props.atCommit} data-testid="code-pane-at-commit">
          At <span className="font-mono">{shortCommitId(props.atCommit)}</span> · read-only
        </span>
      ) : null}
      {onToggleChanges ? (
        <div role="tablist" aria-label="Mode" className="flex">
          <button
            type="button"
            role="tab"
            aria-selected={changes !== true}
            className={`${styles.subTab} ${changes !== true ? styles.subTabActive : ''}`}
            onClick={() => {
              if (changes) onToggleChanges()
            }}
          >
            File
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={changes === true}
            title="Show changes against HEAD"
            className={`${styles.subTab} ${changes ? styles.subTabActive : ''}`}
            onClick={() => {
              if (!changes) onToggleChanges()
            }}
          >
            Changes
          </button>
        </div>
      ) : null}
      {markdown ? (
        <div role="tablist" aria-label="View" className="flex">
          {(['edit', 'preview'] as const).map((v) => (
            <button
              key={v}
              type="button"
              role="tab"
              aria-selected={view === v}
              className={`${styles.subTab} ${view === v ? styles.subTabActive : ''}`}
              onClick={() => onView(v)}
            >
              {props.viewLabels?.[v] ?? (v === 'edit' ? 'Edit' : 'Preview')}
            </button>
          ))}
        </div>
      ) : null}
      <span style={{ flex: 1 }} />
      <button
        type="button"
        aria-pressed={wordWrap === 'on'}
        title="Word wrap (Alt+Z)"
        className={`${TOGGLE} ${wordWrap === 'on' ? TOGGLE_ON : ''}`}
        onClick={onToggleWrap}
      >
        Wrap
      </button>
      {preview ? (
        <button type="button" className={TOGGLE} onClick={onKeepOpen}>
          Keep open
        </button>
      ) : null}
      {props.onCopyLink ? (
        <button
          type="button"
          aria-label="Copy link"
          title="Copy a link that opens this file in each viewer's Overdeck"
          className={TOGGLE}
          onClick={props.onCopyLink}
        >
          <Link size={13} aria-hidden />
        </button>
      ) : null}
      {onReveal ? (
        <button type="button" aria-label="Reveal in files" title="Reveal in files" className={TOGGLE} onClick={onReveal}>
          <LocateFixed size={13} aria-hidden />
        </button>
      ) : null}
    </div>
  )
}
