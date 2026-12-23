import type { ReactNode } from 'react'
import { Pencil } from 'lucide-react'
import { abbreviateHome } from '../../chat/header/ConversationStatusLine'
import { ProjectMark } from '../../frame/ProjectMark'
import type { ProjectRenameControls } from './useProjectRename'
import styles from './home.module.css'

export interface HomeHeaderProps {
  /** The registered project name, else the deck's project name. */
  title: string
  /** The checkout path, for the title tooltip (the metadata line hides it on narrow panes). */
  path?: string
  /** Inline rename controls (PAN-3156); the pencil renders only when given. */
  rename?: ProjectRenameControls
  /** Colours the tile; absent on the no-project deck, which shows the muted mark. */
  projectKey?: string
  /** Start an issue and New conversation. */
  actions?: ReactNode
  /** HomeMetaLine. */
  meta?: ReactNode
  /** The open message box (PAN-6899). */
  composer?: ReactNode
  facts?: ReactNode
  tools?: ReactNode
}

/**
 * PAN-6898 — the project Home header band (approved mockup A): the project
 * tile, the title (display-lg) with its rename pencil, the primary actions,
 * the metadata line, the open message box, the facts and the tool row. It owns only the layout;
 * ProjectHome fills the slots.
 */
export function HomeHeader({ title, path, rename, projectKey, actions, meta, composer, facts, tools }: HomeHeaderProps) {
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
                  // PAN-6977: a long name takes a second line before any of it is cut. A name with no spaces may
                  // break anywhere, or its hyphens alone would give a narrow title three lines.
                  <span className={styles.titleText} data-one-word={/\s/.test(title) ? undefined : ''}>{title}</span>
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
            </div>
            {rename?.error && <p role="alert" className={styles.error}>{rename.error}</p>}
          </div>
          {actions && <div className={styles.actions}>{actions}</div>}
          {meta}
        </div>
        {composer}
        {facts}
        {tools}
      </div>
    </header>
  )
}
