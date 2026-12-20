import { useState, type ReactNode } from 'react'
import { Pencil, Settings, Users } from 'lucide-react'
import { abbreviateHome } from '../../chat/header/ConversationStatusLine'
import { ProjectMark } from '../../frame/ProjectMark'
import { Modal } from '../../shared/Modal'
import { ProjectSettingsSection } from '../../CommandDeck/ProjectSettingsDisclosure'
import { useProjectTeamDialog } from '../../project/team/projectTeamDialog'
import type { ProjectRenameControls } from './useProjectRename'
import styles from './home.module.css'

export interface HomeHeaderProps {
  /** The registered project name, else the deck's project name. */
  title: string
  /** The registered repository (e.g. `eltmon/overdeck`), shown faint beside the title. */
  subtitle?: string
  /** The checkout path, for the title tooltip (the metadata line hides it on narrow panes). */
  path?: string
  /** Inline rename controls (PAN-3156); the pencil renders only when given. */
  rename?: ProjectRenameControls
  /** Colours the tile and enables Team and Settings; absent on the no-project deck, which shows the muted mark. */
  projectKey?: string
  /** Start an issue and New conversation. */
  actions?: ReactNode
  /** HomeMetaLine. */
  meta?: ReactNode
  /** The last conversation-creation error. */
  errorText?: string
  facts?: ReactNode
  tools?: ReactNode
}

/**
 * PAN-6898 — the project Home header band (approved mockup A): the project
 * tile, the title (display-lg) with its rename pencil, the primary actions,
 * the metadata line, the facts and the tool row. It owns only the layout;
 * ProjectHome fills the slots.
 */
export function HomeHeader({ title, subtitle, path, rename, projectKey, actions, meta, errorText, facts, tools }: HomeHeaderProps) {
  const [settingsOpen, setSettingsOpen] = useState(false)

  return (
    <header className={styles.band} aria-label="Project header">
      <div className={styles.col}>
        <div className={styles.identity}>
          <span className={styles.tile}>
            <ProjectMark size="fill" name={title} projectKey={projectKey} muted={!projectKey} />
          </span>
          <div className={styles.who}>
            <div className={styles.name}>
              <h2 className={`display-lg ${styles.title}`} title={path ? `${title} · ${abbreviateHome(path)}` : title}>
                {rename?.editing ? (
                  <input
                    ref={rename.inputRef}
                    className={styles.renameInput}
                    value={rename.draftName}
                    onChange={(event) => rename.change(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') rename.commit()
                      if (event.key === 'Escape') rename.cancel()
                    }}
                    onBlur={rename.commit}
                    aria-label={`Rename ${title}`}
                    disabled={rename.pending}
                  />
                ) : (
                  title
                )}
              </h2>
              {rename && !rename.editing && (
                <button
                  type="button"
                  className={styles.renameButton}
                  onClick={rename.begin}
                  title="Rename project"
                  aria-label={`Rename ${title}`}
                >
                  <Pencil size={14} />
                </button>
              )}
              {subtitle && <span className={styles.subtitle}>{subtitle}</span>}
            </div>
            {rename?.error && <p role="alert" className={styles.error}>{rename.error}</p>}
          </div>
          {actions && <div className={styles.actions}>{actions}</div>}
          {meta}
        </div>
        {errorText && <p role="alert" className={styles.error}>{errorText}</p>}
        {facts}
        {(tools || projectKey) && (
          <div className={styles.toolSlot}>
            <div className={styles.toolSlotMain}>{tools}</div>
            {projectKey && (
              <>
                <button
                  type="button"
                  className={styles.settingsButton}
                  onClick={() => useProjectTeamDialog.getState().show({ projectKey, projectName: title, issueId: null })}
                >
                  <Users size={14} /> Team
                </button>
                <button type="button" className={styles.settingsButton} onClick={() => setSettingsOpen(true)}>
                  <Settings size={14} /> Settings
                </button>
              </>
            )}
          </div>
        )}
      </div>
      {projectKey && settingsOpen && (
        <Modal title="Project settings" size="wide" onClose={() => setSettingsOpen(false)}>
          <ProjectSettingsSection projectKey={projectKey} />
        </Modal>
      )}
    </header>
  )
}
