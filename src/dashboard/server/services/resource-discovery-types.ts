/** The rows of the issue list that `resource-discovery.ts` builds, apart from it so its helpers can share them. */
import type { IssueState } from '@overdeck/contracts';

import type { PipelineBucket } from '../../../lib/pipeline-membership.js';
import type { EpicProgress } from './epic-progress.js';
import type { TaskTotals } from './resource-discovery-signals.js';

export type ResourceSource = 'tracker' | 'tmux' | 'workspace' | 'branch' | 'pr' | 'prd' | 'vbrief' | 'tasks' | 'docker' | 'remote-agent' | 'conversation';

export interface ResourcePullRequest {
  number: number;
  title: string;
  url?: string;
  state: string;
  isDraft: boolean;
}

export interface ResourceDetails {
  hasWorkspace: boolean;
  localBranchCount: number;
  remoteBranchCount: number;
  tmuxSessionCount: number;
  prs: ResourcePullRequest[];
  hasXbrief: boolean;
  hasTasks: boolean;
  hasPrd: boolean;
  dockerContainerCount: number;
  /** Current HEAD of the agent's workspace, or null when no workspace exists. */
  actualBranch: string | null;
  /** True when the workspace HEAD differs from the expected feature/<id> branch. */
  branchDrifted: boolean;
  /** True when a feature/* or bypass/* branch for the issue has unmerged commits not on main. */
  branchAheadOfMain: boolean;
  /** True when the workspace path is configured but missing on disk. */
  workspaceMissing: boolean;
  /** Remote (fly.io) work agent for this issue, when one is active (PAN-1676). */
  remoteAgent: { vmName: string; status: string; model: string; startedAt: string } | null;
  /** Non-archived conversations explicitly linked to this issue. */
  conversations: Array<{ id: number; name: string; title: string | null; status: string; origin?: 'linked' }>;
}

export interface ResourceDetailIdentifiers {
  workspacePaths: string[];
  localBranchNames: string[];
  remoteBranchNames: string[];
  tmuxSessionNames: string[];
  prs: Array<{
    number: number;
    title: string;
    state: string;
    isDraft: boolean;
  }>;
  dockerContainerNames: string[];
}

export interface ResourceAllocatedIssue {
  issueId: string;
  title: string;
  projectName: string;
  branch: string;
  status: string;
  stateLabel: string;
  agentStatus: string | null;
  hasPlanning: boolean;
  hasPrd: boolean;
  hasState: boolean;
  isShadow: boolean;
  isRally: boolean;
  childCount?: number;
  completedCount?: number;
  inProgressCount?: number;
  /** PAN-7647: when the tracker got the issue. A kept list from before this field has none. */
  createdAt?: string;
  /** PAN-6922: set on an issue labelled epic; childTotal 0 = no children known. */
  epic?: EpicProgress;
  /** Derived issue state (FR-6); null when it could not be read. */
  state: IssueState | null;
  rawTrackerState?: string;
  resourceSources: ResourceSource[];
  resourceDetails: ResourceDetails;
  taskTotals: TaskTotals | null;
  pipelineBucket?: PipelineBucket;
  /** PAN-2822: planned_backlog caused solely by the L6 spec lens — display surfaces may hide these. */
  specOnlyPlanned?: boolean;
  /** Live resource residue attached to a resolver-rejected terminal issue. */
  resourceDrift?: boolean;
  /** PAN-7251: from the last scan before this start, not checked yet; says nothing about now. */
  kept?: true;
}
