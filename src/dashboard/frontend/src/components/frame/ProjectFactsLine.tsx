/**
 * ProjectFactsLine — a project's CI, deploy and GitHub identity in one quiet
 * line (PAN-7480). A fact that is not known renders nothing, and a line without
 * facts takes no room.
 */

import { ProjectCiChip } from '../CommandDeck/ProjectCiChip';
import { ProjectDeployChip } from '../CommandDeck/ProjectDeployChip';
import { ProjectIdentityChip } from '../CommandDeck/ProjectTree/ProjectIdentityChip';

export function ProjectFactsLine({ projectKey, className = '' }: { projectKey: string; className?: string }) {
  return (
    <div data-testid="project-facts" className={`flex flex-wrap items-center gap-x-2 empty:hidden ${className}`}>
      <ProjectCiChip projectKey={projectKey} />
      <ProjectDeployChip projectKey={projectKey} />
      <ProjectIdentityChip projectKey={projectKey} />
    </div>
  );
}
