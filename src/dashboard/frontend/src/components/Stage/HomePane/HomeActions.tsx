import { useRef, useState, type ButtonHTMLAttributes } from 'react'
import { ChevronDown, Code2, FileCode, Folder, GitCommit, Globe, ListPlus, Plus, Settings, Terminal, Users, type LucideIcon } from 'lucide-react'
import { currentPlatform, formatSpec } from '../../../lib/shortcuts/keys'
import { ProjectSettingsSection } from '../../CommandDeck/ProjectSettingsDisclosure'
import { EDITOR_LABELS, openFolderInEditor, useAvailableEditors } from '../../PanOpenInPicker'
import { useProjectTeamDialog } from '../../project/team/projectTeamDialog'
import { useOpenMainCheckout } from '../../workspace/openMainWorkspace'
import { NewConversationControl } from '../../frame/NewConversationButton'
import { MenuItemButton, MenuOverlay, PopoverSurface } from '../../shared/ContextMenu'
import { Modal } from '../../shared/Modal'
import styles from './home.module.css'

export interface HomePrimaryActionsProps {
  /** The project New conversation creates in: the deck's, as the left column's button uses. */
  newConversationProjectKey?: string
  /** The message box New conversation opens (useHomeMessageBox). */
  box: {
    open: boolean
    /** A conversation is being created; the box can't close. */
    busy: boolean
    hasDraft: boolean
    returnFocus: boolean
    expand: () => void
    collapse: () => void
  }
  /** Given only for a registered project; the dialog itself handles one with no tracker (PAN-6887). */
  onStartIssue?: () => void
}

/**
 * PAN-6898 — the band's two primary actions. While the message box is open
 * (PAN-6899) it holds both, and only Close stays here. It never registers the `N`
 * shortcut: the left column's NewConversationButton owns `deck.new-conversation`.
 */
export function HomePrimaryActions({ newConversationProjectKey, box, onStartIssue }: HomePrimaryActionsProps) {
  if (box.open) {
    return (
      <button type="button" className={styles.startIssue} disabled={box.busy} onClick={box.collapse}>
        Close<span className="sr-only">{' the message box'}</span>
        <kbd aria-hidden className={styles.escKey}>Esc</kbd>
      </button>
    )
  }
  return (
    <>
      {onStartIssue && (
        <button type="button" className={styles.startIssue} onClick={onStartIssue}>
          <ListPlus size={15} aria-hidden />
          Start an issue…
        </button>
      )}
      <NewConversationControl
        variant="primary"
        projectKey={newConversationProjectKey}
        label={box.hasDraft ? 'Continue draft' : 'New conversation'}
        autoFocus={box.returnFocus}
        onPress={box.expand}
      />
    </>
  )
}

export interface HomeToolsProps {
  /** The registered project key; project-only tools render only with it. */
  projectKey?: string
  /** The project name, for the Team dialog. */
  title: string
  /** The registered checkout path, for Open in <editor>. */
  projectPath?: string
  onFiles?: () => void
  onChanges?: () => void
  onTerminal: () => void
  onBrowser: () => void
  onNewWorkspace?: (projectKey: string) => void
}

function openWorkspaceCreation(projectKey: string) {
  window.history.pushState({ tab: 'workspace-new' }, '', `/workspaces/new?project=${encodeURIComponent(projectKey)}`)
  window.dispatchEvent(new PopStateEvent('popstate'))
}

function Tool({ name, label, title = label, icon: Icon, children, ...rest }: {
  name: string
  label: string
  icon: LucideIcon
} & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button" className={styles.tool} data-tool={name} aria-label={label} title={title} {...rest}>
      <Icon size={14} aria-hidden />
      {children}
    </button>
  )
}

/**
 * PAN-6898 — the band's one tool row. It never wraps: home.module.css hides
 * labels, then whole tools, as the pane narrows, and More ▾ holds the hidden
 * ones. Both copies of a tool call the same handler; only CSS decides which shows.
 */
export function HomeTools({ projectKey, title, projectPath, onFiles, onChanges, onTerminal, onBrowser, onNewWorkspace }: HomeToolsProps) {
  const [moreOpen, setMoreOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const moreRef = useRef<HTMLButtonElement>(null)
  const { editors, preferred } = useAvailableEditors()
  const mainCheckout = useOpenMainCheckout()
  const platform = currentPlatform()
  const editor = projectPath && preferred && editors.includes(preferred) ? preferred : null
  const editorLabel = editor ? EDITOR_LABELS[editor] : ''

  const closeMore = () => setMoreOpen(false)
  const openEditor = () => {
    if (projectPath && editor) void openFolderInEditor(projectPath, editor)
  }
  const openCheckout = () => {
    if (projectKey) void mainCheckout.open(projectKey)
  }
  const newWorkspace = () => {
    if (projectKey) (onNewWorkspace ?? openWorkspaceCreation)(projectKey)
  }
  const fromMore = (run: () => void) => () => {
    closeMore()
    run()
  }

  return (
    <>
      <div role="toolbar" aria-label="Project tools" className={styles.tools} data-has-more={projectKey ? '' : undefined}>
        {projectKey && (
          <>
            <Tool
              name="files"
              label="Files"
              title={`Files (${formatSpec(platform === 'mac' ? 'Meta+Shift+E' : 'Ctrl+Shift+E', platform)})`}
              icon={FileCode}
              onClick={onFiles}
            >
              Files
            </Tool>
            <Tool name="changes" label="Changes on main" icon={GitCommit} onClick={onChanges}>
              <span>Changes<span className={styles.wide}> on main</span></span>
            </Tool>
          </>
        )}
        <Tool name="terminal" label="Terminal" title={platform === 'mac' ? 'Terminal (⌘T)' : 'Terminal'} icon={Terminal} onClick={onTerminal}>
          Terminal
        </Tool>
        <Tool name="browser" label="Browser" icon={Globe} onClick={onBrowser}>Browser</Tool>
        {editor && (
          <Tool name="editor" label={`Open in ${editorLabel}`} icon={Code2} onClick={openEditor}>
            <span><span className={styles.wide}>Open in </span>{editorLabel}</span>
          </Tool>
        )}
        {projectKey && (
          <>
            <span aria-hidden className={styles.separator} />
            <Tool name="checkout" label="Main checkout" icon={Folder} disabled={mainCheckout.opening} onClick={openCheckout}>
              Main checkout
            </Tool>
            <Tool name="workspace" label="New workspace" icon={Plus} onClick={newWorkspace}>New workspace</Tool>
            <div className={styles.more}>
              <button
                ref={moreRef}
                type="button"
                className={styles.tool}
                data-tool="more"
                aria-label="More"
                title="More"
                aria-haspopup="menu"
                aria-expanded={moreOpen}
                onClick={() => setMoreOpen(!moreOpen)}
              >
                More
                <ChevronDown size={14} aria-hidden />
              </button>
              {moreOpen && (
                <>
                  <MenuOverlay onClick={closeMore} />
                  <PopoverSurface
                    role="menu"
                    aria-label="More actions"
                    onClose={closeMore}
                    returnFocusRef={moreRef}
                    className="absolute right-0 top-full z-[1000] mt-1 w-[220px]"
                  >
                    {/* The always-visible items come first: the surface focuses its first button, and a hidden one takes no focus. */}
                    <MenuItemButton disabled={mainCheckout.opening} onClick={fromMore(openCheckout)}>Main checkout</MenuItemButton>
                    <MenuItemButton onClick={fromMore(newWorkspace)}>New workspace</MenuItemButton>
                    <MenuItemButton className={styles.tinyOnly} onClick={fromMore(onBrowser)}>Browser</MenuItemButton>
                    {editor && (
                      <MenuItemButton className={styles.tinyOnly} onClick={fromMore(openEditor)}>{`Open in ${editorLabel}`}</MenuItemButton>
                    )}
                  </PopoverSurface>
                </>
              )}
            </div>
            <span className={styles.spacer} />
            <Tool
              name="team"
              label="Team"
              icon={Users}
              onClick={() => useProjectTeamDialog.getState().show({ projectKey, projectName: title, issueId: null })}
            >
              <span className={styles.wide}>Team</span>
            </Tool>
            <Tool name="settings" label="Settings" title="Project settings" icon={Settings} onClick={() => setSettingsOpen(true)}>
              <span className={styles.wide}>Settings</span>
            </Tool>
          </>
        )}
      </div>
      {projectKey && settingsOpen && (
        <Modal title="Project settings" size="wide" onClose={() => setSettingsOpen(false)}>
          <ProjectSettingsSection projectKey={projectKey} />
        </Modal>
      )}
    </>
  )
}
