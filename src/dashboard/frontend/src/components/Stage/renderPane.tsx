import type { WorkspacePane } from '../../lib/panesStore'
import { TerminalPane } from './panes/TerminalPane'
import { CommitsPane } from './panes/CommitsPane'
import { PlanPane } from './panes/PlanPane'
import { DocsPane } from './panes/DocsPane'
import { AgentPane } from './panes/AgentPane'
import { BrowserPane } from './panes/BrowserPane'
import { EditorPane } from './panes/EditorPane'
import { CodePaneSlot } from '../explorer/code/CodePaneSlot'
import { WikiPaneSlot } from '../wiki/WikiPaneSlot'
import { TimelapsePaneSlot } from '../timelapse/TimelapsePaneSlot'
import { ArchMapPaneSlot } from '../arch-map/ArchMapPaneSlot'
import type { StageContext, PaneWrapperProps } from './types'
import styles from './stage.module.css'

/** Safe fallback for pane types whose wrapper has not been built yet. */
function PanePlaceholder({ pane }: PaneWrapperProps) {
  return (
    <div className={styles.placeholder} data-pane-type={pane.paneType}>
      <div className={styles.placeholderTitle}>{pane.label}</div>
      <div className={styles.placeholderHint}>
        This {pane.paneType} pane is not implemented yet.
      </div>
    </div>
  )
}

/** Dispatch a non-home/non-issue pane to its wrapper. The home and issue panes
 * are composed by the caller's render props (they need project/issue data), so
 * they are handled before this. */
export function renderPane(pane: WorkspacePane, ctx: StageContext) {
  switch (pane.paneType) {
    case 'terminal':
      return <TerminalPane pane={pane} ctx={ctx} />
    case 'commits':
      return <CommitsPane pane={pane} ctx={ctx} />
    case 'plan':
      return <PlanPane pane={pane} ctx={ctx} />
    case 'docs':
      return <DocsPane pane={pane} ctx={ctx} />
    case 'agent':
      return <AgentPane pane={pane} ctx={ctx} />
    case 'browser':
      return <BrowserPane pane={pane} ctx={ctx} />
    case 'editor':
      return <EditorPane pane={pane} ctx={ctx} />
    case 'code':
      return <CodePaneSlot pane={pane} ctx={ctx} />
    case 'wiki':
      return <WikiPaneSlot pane={pane} ctx={ctx} />
    case 'timelapse':
      return <TimelapsePaneSlot pane={pane} ctx={ctx} />
    case 'arch-map':
      return <ArchMapPaneSlot pane={pane} ctx={ctx} />
    default:
      return <PanePlaceholder pane={pane} ctx={ctx} />
  }
}
