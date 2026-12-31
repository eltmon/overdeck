/**
 * ProjectFactsLine — a project's CI, deploy and GitHub identity in one quiet
 * line (PAN-7480). The switcher menu shows all that is known. The Issues pane
 * (`onlyNews`) shows what is worth a look: CI that runs or failed, a deploy, a
 * project that is not signed in, the time of a list kept from before a
 * restart, or a list of tickets that is still being read (PAN-7690). Without a fact to show there is no line.
 */

import { deriveProjectCi } from '@overdeck/contracts';
import { useProjectNews, useQuietNews } from '../../lib/projectNews';
import { selectProjectCi, selectProjectDeploy, useDashboardStore } from '../../lib/store';
import { ProjectCiChip } from '../CommandDeck/ProjectCiChip';
import { ProjectDeployChip } from '../CommandDeck/ProjectDeployChip';
import { keptWords, scanTime, type ProjectScanGap } from '../CommandDeck/projectScan';
import { ProjectIdentityChip } from '../CommandDeck/ProjectTree/ProjectIdentityChip';
import { findProjectIdentity, useGitHubIdentities } from '../CommandDeck/ProjectTree/useGitHubIdentities';
import { TicketsBeingRead } from '../tickets-being-read/TicketsBeingRead';
import { useTicketsBeingRead } from '../tickets-being-read/useTicketsBeingRead';

export function ProjectFactsLine({ projectKey, onlyNews = false, scan, keptAt, className = '' }: {
  projectKey: string;
  onlyNews?: boolean;
  scan?: ProjectScanGap;
  keptAt?: string;
  className?: string;
}) {
  const ci = useDashboardStore((state) => {
    const record = selectProjectCi(projectKey)(state);
    return record && Object.keys(record.suites).length > 0 ? deriveProjectCi(record).state : null;
  });
  const deploying = useDashboardStore((state) => selectProjectDeploy(projectKey)(state) !== undefined);
  const identity = findProjectIdentity(useGitHubIdentities().data, projectKey)?.project.mode ?? null;

  // PAN-8099: a failure that the user cannot repair is not shown, so the news is asked for only then.
  const news = useProjectNews(ci === 'failure').byKey.get(projectKey);
  const isQuietFailure = useQuietNews(news?.ofOthers === true)(news) && ci === 'failure';

  const showCi = ci !== null && !(onlyNews && ci === 'success') && !isQuietFailure;
  const showIdentity = identity !== null && !(onlyNews && identity !== 'none');
  const kept = scan && keptAt ? { scan, keptAt } : null;
  const isReading = useTicketsBeingRead({ projectKey }).length > 0;
  if (!showCi && !deploying && !showIdentity && !kept && !isReading) return null;
  return (
    <div data-testid="project-facts" className={`flex flex-wrap items-center gap-x-2 text-[11px] text-muted-foreground ${className}`}>
      {showCi && <ProjectCiChip projectKey={projectKey} />}
      {deploying && <ProjectDeployChip projectKey={projectKey} />}
      {showIdentity && <ProjectIdentityChip projectKey={projectKey} />}
      <TicketsBeingRead projectKey={projectKey} className="text-[11px]" />
      {kept && <span data-testid="issues-kept" title={keptWords(kept.scan, kept.keptAt)}>as of {scanTime(kept.keptAt)}</span>}
    </div>
  );
}
