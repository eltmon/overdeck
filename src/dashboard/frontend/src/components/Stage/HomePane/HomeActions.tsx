import { useRef, useState, type ReactNode } from 'react'
import { ChevronDown, Code2, FileCode, GitCommit, Globe, ListPlus, Terminal } from 'lucide-react'
import { currentPlatform, formatSpec } from '../../../lib/shortcuts/keys'
import { EDITOR_LABELS, openFolderInEditor, useAvailableEditors } from '../../PanOpenInPicker'
import { useOpenMainCheckout } from '../../workspace/openMainWorkspace'
import { NewConversationControl } from '../../frame/NewConversationButton'
import { MenuItemButton, MenuOverlay, PopoverSurface } from '../../shared/ContextMenu'

export interface HomeActionsProps {
  /** The registered project key; project-only actions render only with it. */
  projectKey?: string
  /**
   * The project the New conversation dialog preselects: the deck's project
   * key, as the left column's NewConversationButton passes. Defaults to
   * `projectKey`.
   */
  newConversationProjectKey?: string
  /** The registered checkout path, for Open in <editor>. */
  projectPath?: string
  /** The project has an issue prefix, so Start an issue… can resolve ids. */
  hasIssuePrefix: boolean
  /** A conversation is being created; quick creation is disabled. */
  busy: boolean
  /** The last conversation-creation error, shown inline. */
  errorText?: string
  onNewConversation: () => void
  onFiles?: () => void
  onChanges?: () => void
  onTerminal: () => void
  onBrowser: () => void
  onStartIssue?: () => void
  onNewWorkspace?: (projectKey: string) => void
}

const ACT = 'inline-flex h-9 items-center gap-2 rounded-lg border border-border bg-card px-2.5 text-[13px] text-foreground hover:bg-accent disabled:cursor-not-allowed disabled:opacity-60'
const KEYCAP = 'keycap ml-1 rounded-md px-1.5 font-mono text-xs text-muted-foreground'

function Keycap({ children }: { children: ReactNode }) {
  return <span className={KEYCAP} aria-hidden>{children}</span>
}

function openWorkspaceCreation(projectKey: string) {
  window.history.pushState({ tab: 'workspace-new' }, '', `/workspaces/new?project=${encodeURIComponent(projectKey)}`)
  window.dispatchEvent(new PopStateEvent('popstate'))
}

/**
 * PAN-5294 G-D4 — the project Home action row: New conversation (split
 * button with the sidebar defaults), Files, Changes on main, Terminal, Open in
 * <editor>, Start an issue…, Browser, and More ▾ (Main checkout, New workspace).
 * It never registers the `N` shortcut: the left column's
 * NewConversationButton owns `deck.new-conversation`.
 */
export function HomeActions({
  projectKey,
  newConversationProjectKey = projectKey,
  projectPath,
  hasIssuePrefix,
  busy,
  errorText,
  onNewConversation,
  onFiles,
  onChanges,
  onTerminal,
  onBrowser,
  onStartIssue,
  onNewWorkspace,
}: HomeActionsProps) {
  const [moreOpen, setMoreOpen] = useState(false)
  const moreRef = useRef<HTMLButtonElement>(null)
  const { editors, preferred } = useAvailableEditors()
  const mainCheckout = useOpenMainCheckout()
  const platform = currentPlatform()
  const editor = preferred && editors.includes(preferred) ? preferred : null
  const close = () => setMoreOpen(false)

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-1.5" role="toolbar" aria-label="Project actions">
        <div className="w-[224px] max-w-full">
          <NewConversationControl
            projectKey={newConversationProjectKey}
            quickCreate={onNewConversation}
            busy={busy}
          />
        </div>

        {projectKey && onFiles && (
          <button type="button" className={ACT} onClick={onFiles}>
            <FileCode size={14} aria-hidden />
            Files
            <Keycap>{formatSpec(platform === 'mac' ? 'Meta+Shift+E' : 'Ctrl+Shift+E', platform)}</Keycap>
          </button>
        )}

        {projectKey && onChanges && (
          <button type="button" className={ACT} onClick={onChanges}>
            <GitCommit size={14} aria-hidden />
            Changes on main
          </button>
        )}

        <button type="button" className={ACT} onClick={onTerminal}>
          <Terminal size={14} aria-hidden />
          Terminal
          {platform === 'mac' && <Keycap>⌘T</Keycap>}
        </button>

        <button type="button" className={ACT} onClick={onBrowser}>
          <Globe size={14} aria-hidden />
          Browser
        </button>

        {editor && projectPath && (
          <button type="button" className={ACT} onClick={() => void openFolderInEditor(projectPath, editor)}>
            <Code2 size={14} aria-hidden />
            {`Open in ${EDITOR_LABELS[editor]}`}
          </button>
        )}

        {hasIssuePrefix && onStartIssue && (
          <button type="button" className={ACT} onClick={onStartIssue}>
            <ListPlus size={14} aria-hidden />
            Start an issue…
          </button>
        )}

        <div className="relative inline-flex">
          <button
            ref={moreRef}
            type="button"
            className={ACT}
            aria-haspopup="menu"
            aria-expanded={moreOpen}
            onClick={() => setMoreOpen(!moreOpen)}
          >
            More
            <ChevronDown size={14} aria-hidden />
          </button>
          {moreOpen && (
            <>
              <MenuOverlay onClick={close} />
              <PopoverSurface
                role="menu"
                aria-label="More actions"
                onClose={close}
                returnFocusRef={moreRef}
                className="absolute left-0 top-full z-[1000] mt-1 w-[220px]"
              >
                {projectKey && (
                  <MenuItemButton
                    disabled={mainCheckout.opening}
                    onClick={() => {
                      close()
                      void mainCheckout.open(projectKey)
                    }}
                  >
                    Main checkout
                  </MenuItemButton>
                )}
                {projectKey && (
                  <MenuItemButton
                    onClick={() => {
                      close()
                      if (onNewWorkspace) onNewWorkspace(projectKey)
                      else openWorkspaceCreation(projectKey)
                    }}
                  >
                    New workspace
                  </MenuItemButton>
                )}
              </PopoverSurface>
            </>
          )}
        </div>
      </div>
      {errorText && <p role="alert" className="text-[12px] text-destructive">{errorText}</p>}
    </div>
  )
}
