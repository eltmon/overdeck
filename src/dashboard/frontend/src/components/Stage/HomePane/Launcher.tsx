import { useCallback, useEffect, useRef, useState, type ReactNode, type KeyboardEvent, type Ref } from 'react'
import { Terminal, Globe, MessagesSquare } from 'lucide-react'
import { AgentIcon } from './AgentIcon'
import { orderIntents } from './launcherOrdering'
import { useLauncherFocusStore } from '../launcherFocusStore'
import styles from '../stage.module.css'

export type LauncherIntentKind = 'agent' | 'terminal' | 'web' | 'talk'

export interface LauncherIntent {
  /** Stable id — 'claude-code' | 'terminal' | 'web' | 'codex' | an agent id. */
  id: string
  kind: LauncherIntentKind
  /** Agent display name for kind 'agent' (e.g. "Claude Code", "Codex"). */
  agentName?: string
  /** Keyboard hint shown on the row, e.g. "⌘↵". */
  keys?: string
}

/** Default intent set + order. The `launcher-ordering` task refines ordering;
 * the `launcher-wiring` task maps selection to actions. */
export const DEFAULT_INTENTS: LauncherIntent[] = [
  { id: 'claude-code', kind: 'agent', agentName: 'Claude Code', keys: '⌘↵' },
  { id: 'terminal', kind: 'terminal', keys: '⌃↵' },
  { id: 'web', kind: 'web', keys: '⌥↵' },
  { id: 'codex', kind: 'agent', agentName: 'Codex', keys: '⌘⇧↵' },
]

/** Row label per the PRD rules: terminal→"Run in terminal:", web→"Search the
 * web:", agent→"Ask {agentName}:". */
export function intentLabel(intent: LauncherIntent): string {
  switch (intent.kind) {
    case 'terminal':
      return 'Run in terminal:'
    case 'web':
      return 'Search the web:'
    case 'talk':
      return 'Talk it through first:'
    case 'agent':
      return `Ask ${intent.agentName ?? 'agent'}:`
  }
}

function IntentIcon({ kind, id, label }: { kind: LauncherIntentKind; id: string; label?: string }) {
  if (kind === 'agent') return <AgentIcon id={id} label={label} size={14} />
  if (kind === 'talk') return <MessagesSquare size={14} />
  const Icon = kind === 'terminal' ? Terminal : Globe
  return <Icon size={14} />
}

export interface LauncherProps {
  intents?: LauncherIntent[]
  /** Fired when a row is chosen (click or Enter) with the typed query. */
  onSelect?: (intent: LauncherIntent, query: string) => void
  /** Compact/suppressed mode renders only the quick-action rows (no extras). */
  compact?: boolean
  /** History / file-completion content shown below the rows; hidden in compact. */
  extras?: ReactNode
  placeholder?: string
  /** Suppress submissions while an existing launch is in progress. */
  busy?: boolean
  /** Presentational launch error shown below the input without clearing its query. */
  errorText?: string
  /** Id of the last-run agent in this workspace; floats it to position 1. */
  lastUsedAgentId?: string | null
  /** This Launcher's deck key; it takes a pending focus request for that deck. */
  focusKey?: string
  /** Forwarded to the underlying input's ref, for callers that need focus control. */
  inputRef?: Ref<HTMLInputElement>
  /** Forwarded to the underlying input's autoFocus. */
  autoFocus?: boolean
  /** Forwarded to the underlying input's data-testid. */
  inputTestId?: string
}

/**
 * Launcher — the HomePane omnibox (PAN-1549). A text input plus a quick-action
 * dropdown (one row per intent, first row auto-selected). The dropdown is
 * hidden while the input is empty; rows use onMouseDown+preventDefault so a
 * click fires the action without blurring the input first.
 */
export function Launcher({
  intents = DEFAULT_INTENTS,
  onSelect,
  compact = false,
  extras,
  placeholder = 'Ask, run, or search…',
  busy = false,
  errorText,
  lastUsedAgentId,
  focusKey,
  inputRef,
  autoFocus,
  inputTestId,
}: LauncherProps) {
  const [query, setQuery] = useState('')
  // The input serves both the caller's inputRef and this Launcher's own
  // focus-request handling, so one callback ref feeds both.
  const ownInputRef = useRef<HTMLInputElement | null>(null)
  const setInputRef = useCallback(
    (node: HTMLInputElement | null) => {
      ownInputRef.current = node
      if (typeof inputRef === 'function') inputRef(node)
      else if (inputRef) (inputRef as { current: HTMLInputElement | null }).current = node
    },
    [inputRef],
  )
  const pendingDeckKey = useLauncherFocusStore((state) => state.pendingDeckKey)
  useEffect(() => {
    if (!focusKey || focusKey !== pendingDeckKey) return
    ownInputRef.current?.focus()
    useLauncherFocusStore.getState().clear()
  }, [focusKey, pendingDeckKey])
  const [selected, setSelected] = useState(0)
  const [menuOpen, setMenuOpen] = useState(false)
  const hasQuery = query.length > 0
  const open = hasQuery && menuOpen
  const ordered = orderIntents({ intents, query, lastUsedAgentId })

  const chooseIntent = (intent: LauncherIntent | undefined) => {
    if (busy || !intent) return
    setMenuOpen(false)
    onSelect?.(intent, query)
  }

  const choose = (index: number) => {
    chooseIntent(ordered[index])
  }

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (!hasQuery) return
    if (e.key === 'ArrowDown') {
      if (!open) return
      e.preventDefault()
      setSelected((s) => Math.min(s + 1, ordered.length - 1))
      return
    }
    if (e.key === 'ArrowUp') {
      if (!open) return
      e.preventDefault()
      setSelected((s) => Math.max(s - 1, 0))
      return
    }
    if (e.key !== 'Enter') return

    // Keyboard accelerators (PRD keymap). Modifier+Enter targets a specific
    // intent regardless of the highlighted row; plain Enter runs the selection.
    if (e.metaKey && e.shiftKey) {
      e.preventDefault()
      chooseIntent(ordered.find((i) => i.id === 'codex')) // ⌘⇧↵ → Codex
    } else if (e.metaKey) {
      e.preventDefault()
      chooseIntent(ordered[0]) // ⌘↵ → top intent ("repeat last")
    } else if (e.ctrlKey) {
      e.preventDefault()
      chooseIntent(ordered.find((i) => i.kind === 'terminal')) // ⌃↵ → terminal
    } else if (e.altKey) {
      e.preventDefault()
      chooseIntent(ordered.find((i) => i.kind === 'web')) // ⌥↵ → web
    } else {
      choose(selected)
    }
  }

  return (
    <div className={styles.launcher}>
      <div className={`${styles.launchBar} field-frame`}>
        <input
          ref={setInputRef}
          autoFocus={autoFocus}
          aria-label="Quick actions"
          data-testid={inputTestId}
          className={styles.launchInput}
          value={query}
          placeholder={placeholder}
          onChange={(e) => {
            setQuery(e.target.value)
            setSelected(0)
            setMenuOpen(e.target.value.length > 0)
          }}
          onKeyDown={onKeyDown}
        />
      </div>
      {errorText && <div className={styles.launchError} role="alert">{errorText}</div>}
      {open && (
        <div className={styles.dropdown} role="listbox" aria-label="Quick actions">
          {ordered.map((intent, index) => (
            <div
              key={intent.id}
              role="option"
              aria-selected={index === selected}
              className={`${styles.ddRow} ${index === selected ? styles.ddRowSel : ''}`}
              onMouseEnter={() => setSelected(index)}
              onMouseDown={(e) => {
                e.preventDefault() // keep input focus
                choose(index)
              }}
            >
              <span className={styles.gicon}>
                <IntentIcon kind={intent.kind} id={intent.id} label={intent.agentName} />
              </span>
              <span className={styles.ddLab}>
                <b>{intentLabel(intent)}</b> {query}
              </span>
              {intent.keys && <span className={styles.ddKeys}>{intent.keys}</span>}
            </div>
          ))}
          {!compact && extras}
        </div>
      )}
    </div>
  )
}
