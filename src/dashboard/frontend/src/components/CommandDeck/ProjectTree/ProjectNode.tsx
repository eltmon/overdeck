import { keptWords, scanTime, SCAN_WORDS } from '../projectScan';
import { useState, useCallback, useMemo, type ReactNode } from 'react';
import { ChevronRight, MessageSquarePlus } from 'lucide-react';
import { FeatureItem, sessionMatchesFilter, type TreeSessionFilter } from './FeatureItem';
import type { Harness } from '../../shared/ModelPicker';
import { ProjectCiChip } from '../ProjectCiChip';
import { ProjectIdentityChip } from './ProjectIdentityChip';
import { ProjectDeployChip } from '../ProjectDeployChip';
import styles from '../styles/command-deck.module.css';

import type { ProjectFeature } from './feature-types';

export type {
  ResourceSource,
  ProjectFeatureResourceDetails,
  ProjectFeatureResourceIdentifiers,
  ProjectFeature,
} from './feature-types';

interface ProjectNodeProps {
  projectKey: string;
  name: string;
  features: ProjectFeature[];
  selectedFeature: string | null;
  onSelectFeature: (issueId: string) => void;
  onSelectProject?: (projectName: string) => void;
  selectedProject?: string | null;
  selectedSessionId?: string | null;
  onSelectSession?: (issueId: string, sessionId: string) => void;
  issueTitles?: Record<string, string>;
  issueCosts?: Record<string, number>;
  filter?: TreeSessionFilter;
  onStopSession?: (sessionId: string) => void;
  onViewTerminal?: (sessionId: string) => void;
  onPauseSession?: (sessionId: string) => void;
  onResumeSession?: (sessionId: string) => void;
  onUnpauseSession?: (sessionId: string) => void;
  onRestartSession?: (sessionId: string, issueId: string, sessionType?: string, role?: string, model?: string, harness?: Harness) => void;
  onDeepWipe?: (issueId: string) => void;
  onOpenStateDir?: (sessionId: string) => void;
  onViewJsonl?: (sessionId: string) => void;
  onCleanupOrphanedResources?: (issueId: string) => void;
  onOpenPlanDialog?: (issueId: string) => void;
  onNewConversation?: (projectKey: string) => void;
  containerStats?: Record<string, { id: string; name: string; cpuPercent: number; memoryUsage: number; status: 'running' | 'stopped' | 'unhealthy' | 'restarting' }>;
  /** PAN-7251: `features` may miss issues, so an empty list is not "none". */
  scan?: 'waiting' | 'failed';
  /** With `scan`: when the rows from before the server's start were read. */
  keptAt?: string;
  /** PAN-5293 F-D17: 'frame' is the left column's Issues section header. */
  variant?: 'tree' | 'frame';
  /** Controls at the right of the frame header (the filter menu). */
  headerActions?: ReactNode;
}

/** PAN-5293 F-D17: the left column remembers whether its Issues section is collapsed. */
export const ISSUES_COLLAPSED_STORAGE_KEY = 'overdeck.ui.leftColumnIssuesCollapsed';

function readIssuesCollapsed(): boolean {
  try { return localStorage.getItem(ISSUES_COLLAPSED_STORAGE_KEY) === 'true'; } catch { return false; }
}

export function ProjectNode({ projectKey, name, features, selectedFeature, onSelectFeature, onSelectProject, selectedProject, selectedSessionId, onSelectSession, issueTitles, issueCosts, filter = 'all', onStopSession, onViewTerminal, onPauseSession, onResumeSession, onUnpauseSession, onRestartSession, onDeepWipe, onOpenStateDir, onViewJsonl, onCleanupOrphanedResources, onOpenPlanDialog, onNewConversation, containerStats, scan, keptAt, variant = 'tree', headerActions }: ProjectNodeProps) {
  const visibleFeatures = useMemo(() => {
    if (filter === 'all') return features;
    return features.filter((feature) =>
      (feature.sessions ?? []).some((session) => sessionMatchesFilter(session, filter)),
    );
  }, [features, filter]);
  // PAN-7251: no zero while the list may miss issues.
  const countText = visibleFeatures.length === 0 && scan && !keptAt ? '–' : visibleFeatures.length;
  const isFrame = variant === 'frame';
  const [expanded, setExpanded] = useState(() => (isFrame ? !readIssuesCollapsed() : visibleFeatures.length > 0));

  const handleSelectProject = useCallback(() => {
    onSelectProject?.(name);
    if (!expanded) setExpanded(true);
  }, [expanded, name, onSelectProject]);

  const handleToggleExpanded = useCallback((e: React.MouseEvent<HTMLSpanElement>) => {
    e.stopPropagation();
    setExpanded(current => !current);
  }, []);

  const toggleFrameSection = useCallback(() => {
    setExpanded((current) => {
      try { localStorage.setItem(ISSUES_COLLAPSED_STORAGE_KEY, String(current)); } catch { /* storage unavailable */ }
      return !current;
    });
  }, []);

  return (
    <div className={styles.projectNode}>
      {isFrame ? (
        <div
          className="flex items-center gap-1.5 px-2 pt-2 pb-1"
          data-component="project-node"
          data-variant="frame"
          data-project-name={name}
        >
          <button
            type="button"
            onClick={toggleFrameSection}
            aria-expanded={expanded}
            data-testid="issues-section-toggle"
            className="flex shrink-0 items-center gap-1 text-left"
          >
            <ChevronRight className={`${styles.chevron} ${expanded ? styles.chevronOpen : ''}`} size={14} />
            <span className="eyebrow">Issues</span>
            <span className={styles.featureCount} data-testid="issues-section-count">{countText}</span>
          </button>
          {scan && keptAt && (
            // In the header, so the rows do not move when the check ends. The column is narrow: the words are in the title.
            <span className="shrink-0 whitespace-nowrap text-[11px] text-muted-foreground" data-testid="issues-kept" title={keptWords(scan, keptAt)}>
              · {scanTime(keptAt)}
            </span>
          )}
          <span className={styles.frameHeaderChips} data-testid="issues-header-chips">
            <ProjectCiChip projectKey={projectKey} />
            <ProjectDeployChip projectKey={projectKey} />
            <ProjectIdentityChip projectKey={projectKey} />
          </span>
          {headerActions && <span className="ml-auto flex shrink-0 items-center">{headerActions}</span>}
        </div>
      ) : (
      <button
        className={styles.projectHeader}
        data-component="project-node"
        data-project-name={name}
        onClick={handleSelectProject}
        style={{ background: selectedProject === name ? 'var(--accent)' : undefined }}
      >
        <span
          onClick={handleToggleExpanded}
          style={{ cursor: 'pointer', display: 'inline-flex', alignItems: 'center' }}
        >
          <ChevronRight
            className={`${styles.chevron} ${expanded ? styles.chevronOpen : ''}`}
            size={14}
          />
        </span>
        <span data-testid="command-deck-tree-title" className={`${styles.projectName} font-display`}>{name}</span>
        <span className={styles.featureCount}>{countText}</span>
        <ProjectCiChip projectKey={projectKey} />
        <ProjectIdentityChip projectKey={projectKey} />
        <ProjectDeployChip projectKey={projectKey} />
        {onNewConversation && (
          <span
            role="button"
            tabIndex={0}
            className={styles.projectAddConvBtn}
            onClick={e => { e.stopPropagation(); onNewConversation(name); }}
            onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.stopPropagation(); onNewConversation(name); } }}
            title="New conversation in this project"
            aria-label={`New conversation in ${name}`}
          >
            <MessageSquarePlus size={12} />
          </span>
        )}
      </button>
      )}

      {expanded && (
        visibleFeatures.length > 0 ? (
          visibleFeatures.map(feature => (
            <FeatureItem
              key={feature.issueId}
              feature={feature}
              isSelected={selectedFeature === feature.issueId}
              onSelect={() => onSelectFeature(feature.issueId)}
              selectedSessionId={selectedSessionId}
              onSelectSession={onSelectSession}
              title={issueTitles?.[feature.issueId.toLowerCase()] || issueTitles?.[feature.issueId] || feature.title}
              cost={issueCosts?.[feature.issueId.toLowerCase()] || issueCosts?.[feature.issueId]}
              filter={filter}
              onStopSession={onStopSession}
              onViewTerminal={onViewTerminal}
              onPauseSession={onPauseSession}
              onResumeSession={onResumeSession}
              onUnpauseSession={onUnpauseSession}
              onRestartSession={onRestartSession}
              onDeepWipe={onDeepWipe}
              onOpenStateDir={onOpenStateDir}
              onViewJsonl={onViewJsonl}
              onCleanupOrphanedResources={onCleanupOrphanedResources}
              onOpenPlanDialog={onOpenPlanDialog}
              containerStats={containerStats}
            />
          ))
        ) : (
          <div className={styles.emptyProject}>{scan && !keptAt ? SCAN_WORDS[scan].line : '(no active features)'}</div>
        )
      )}
    </div>
  );
}
