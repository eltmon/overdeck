import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { join, dirname } from 'path';
import { Effect } from 'effect';
import { renderPrompt } from './prompts.js';
import { isDeftPipelineIssue } from '../deft/issue-pipeline.js';
import { buildDeftWorkAgentPrompt } from '../deft/kickoff.js';
import { RALLY_ID } from '../issue-id-pattern.js';
import { issueProjectConfig } from '../issue-project-path.js';
import { extractTeamPrefix, findProjectByPath } from '../projects.js';
import { resolveVerificationTestsMode } from './verification-tests-mode.js';
import { issuePushPolicy } from '../projects/push-policy.js';
import { issueStaysLocal } from '../projects/stays-local.js';
import { splitProjectOf } from '../projects/issues-repo.js';
import { PRIVATE_TICKET_RULE } from '../projects/ticket-text.js';
import { inlinePlanPending } from '../planning/inline-plan.js';
import { getReadableWorkspacePanPaths, readWorkspaceContext, readFeedback, writeWorkspaceContext, resolvePlanningDraftPath } from '../pan-dir/index.js';
import { findPlanSync, readWorkspacePlanSync, readPlanSync, readWorkspacePlan } from '../xbrief/io.js';
import { createActiveSlice, getDispatchableItems } from '../xbrief/dag.js';
import { subItemsOf } from '../xbrief/types.js';
import { loadConfigSync } from '../config.js';
import { createJiraTrackerForProject, createRallyTrackerForIssue, createTrackerFromConfig } from '../tracker/factory.js';
import { NotImplementedError } from '../tracker/interface.js';
import type { IssueTracker, TrackerType } from '../tracker/interface.js';
import type { TrackersConfig } from '../config.js';
import { resolveTrackerType } from '../tracker-utils.js';
import { commentsForPrompt } from '../tracker/foreign-comments.js';
import { buildTrackerTextEnvelope, droppedCommentsNotice } from '../tracker/untrusted-text.js';
import { buildMemberProjectsContext, buildTaskCheckoutsContext } from './work-agent-prompt-members.js';
import { buildReleaseConsumeContext } from './work-agent-prompt-release.js';

export interface WorkAgentPromptContext {
  issueId: string;
  env: 'LOCAL' | 'REMOTE';
  workspacePath: string;
  projectRoot?: string;
  /** Skip dynamic context gathering (filesystem reads). True for REMOTE/dashboard. */
  skipDynamicContext?: boolean;
  /** Pre-fetched tracker context (new comments, status). Injected by callers. */
  trackerContext?: string;
  memoryContext?: string;
}

export async function buildWorkAgentPrompt(ctx: WorkAgentPromptContext): Promise<string> {
  // PAN-1872: tolerate a missing issueId defensively so callers in recovery
  // paths (e.g. pan start after a sync-main conflict) do not crash on
  // `Cannot read properties of undefined (reading 'toUpperCase')`.
  const issueId = ctx.issueId ?? '';
  const issueIdLower = issueId.toLowerCase();
  // PAN-4820: an issue on Deft's pipeline gets Deft's kickoff instead.
  if (issueId && await isDeftPipelineIssue(issueId)) return buildDeftWorkAgentPrompt(ctx);

  let stitchDesignsStr = '';
  let featureContextStr = '';
  let polyrepoContextStr = '';
  let pendingFeedbackStr = '';

  if (!ctx.skipDynamicContext && ctx.projectRoot) {
    const planningContent = await readPlanningContext(ctx.workspacePath, ctx.projectRoot);
    const featureContext = await readFeatureContext(ctx.workspacePath, issueId);

    const stitchDesigns = extractStitchDesigns(planningContent);
    if (stitchDesigns) {
      stitchDesignsStr = stitchDesigns;
    }

    const activeSliceContext = await buildActiveSliceContext(ctx.workspacePath, issueId);
    if (activeSliceContext) {
      featureContextStr = activeSliceContext;
    } else if (featureContext) {
      featureContextStr = featureContext;
    }

    // PAN-6944: a spanning issue also gets its member table ('' otherwise).
    polyrepoContextStr = [buildPolyrepoContext(issueId, ctx.workspacePath), buildMemberProjectsContext(issueId, ctx.workspacePath)].filter(Boolean).join('\n');
    pendingFeedbackStr = await readPendingFeedback(ctx.workspacePath);
  }

  return await Effect.runPromise(renderPrompt({
    name: 'work',
    vars: {
      ISSUE_ID: issueId,
      ISSUE_ID_LOWER: issueIdLower,
      WORKSPACE_PATH: ctx.workspacePath,
      BRANCH_NAME: `feature/${issueIdLower}`,
      LOCAL: ctx.env === 'LOCAL',
      REMOTE: ctx.env === 'REMOTE',
      PROJECT_ROOT: ctx.projectRoot || '',
      STITCH_DESIGNS: stitchDesignsStr,
      FEATURE_CONTEXT: featureContextStr,
      POLYREPO_CONTEXT: polyrepoContextStr,
      PENDING_FEEDBACK: pendingFeedbackStr,
      NEW_TRACKER_CONTEXT: ctx.trackerContext || '',
      MEMORY_CONTEXT: ctx.memoryContext || '',
      // Review of #3993 (PAN-3965): the test wording follows the project —
      // "the suite runs on CI" only where it does, `npx vitest` only for vitest.
      TESTS_ON_CI: projectRunsTestsOnCi(ctx.projectRoot),
      USES_VITEST: usesVitest(ctx.workspacePath) || (ctx.projectRoot ? usesVitest(ctx.projectRoot) : false),
      // PAN-7128: push_policy: operator — commit locally, never push, finish with pan done.
      OPERATOR_PUSH: issuePushPolicy(issueId) === 'operator',
      // PAN-8021: push_policy: never — also OPERATOR_PUSH, but nobody pushes and pan done starts the review.
      STAYS_LOCAL: issueStaysLocal(issueId),
      // PAN-8090: a ticket in a repository of its own — what may not be written, and who publishes.
      PRIVATE_TICKET: splitProjectOf(issueId) ? PRIVATE_TICKET_RULE : '',
      // PAN-7326: the small path — this agent plans the issue itself until its plan is finalized.
      INLINE_PLAN: ctx.env === 'LOCAL' && await inlinePlanPending(ctx.workspacePath),
    },
  }));
}


/** True when the project at `projectRoot` runs its test gate on CI (`verification.tests`). */
function projectRunsTestsOnCi(projectRoot: string | undefined): boolean {
  if (!projectRoot) return false;
  try {
    return resolveVerificationTestsMode(findProjectByPath(projectRoot)) === 'ci';
  } catch {
    return false;
  }
}

/** True when the checkout at `dir` tests with vitest (a vitest config, or vitest in package.json). */
function usesVitest(dir: string): boolean {
  try {
    if (readdirSync(dir).some((name) => /^vitest\.(?:config|workspace)\.[cm]?[jt]s$/.test(name))) return true;
    const packageJson = join(dir, 'package.json');
    return existsSync(packageJson) && /"vitest"\s*:/.test(readFileSync(packageJson, 'utf-8'));
  } catch {
    return false;
  }
}

async function buildActiveSliceContext(workspacePath: string, issueId: string): Promise<string> {
  try {
    const doc = await Effect.runPromise(readWorkspacePlan(workspacePath));
    if (!doc) return '';
    const nextItem = getDispatchableItems(doc, new Set())[0]
      ?? doc.plan.items.find(item => item.status === 'running')
      ?? doc.plan.items.find(item => item.status !== 'completed' && item.status !== 'cancelled' && item.status !== 'blocked');
    if (!nextItem) return '';
    // PAN-1872: guard against an undefined issueId so a malformed context does not
    // mask a sync-main conflict with `Cannot read properties of undefined (reading 'toUpperCase')`.
    const normalizedIssueId = (issueId ?? '').toUpperCase();
    const currentItemIds = doc.plan.items
      .filter(item => item.status === 'running' || item.id === nextItem.id)
      .map(item => item.id);
    const slice = createActiveSlice(doc, {
      issueId: normalizedIssueId,
      itemId: nextItem.id,
      currentItemIds,
      // PAN-1517: swarmRuntime is gone — no synthesisOutputs to pass.
      synthesisOutputs: undefined,
    });
    const checkouts = buildTaskCheckoutsContext(issueId, workspacePath, doc.plan);
    const releases = buildReleaseConsumeContext(issueId, workspacePath, doc.plan);
    return [
      '## Active xBRIEF Slice (Canonical Task Graph)',
      '',
      slice.prompt,
      '',
      ...(checkouts ? [checkouts, ''] : []),
      ...(releases ? [releases] : []),
      '_The merged xBRIEF is the canonical task authority._',
    ].join('\n');
  } catch {
    return '';
  }
}

/**
 * Read pending specialist feedback from workspace `.pan/feedback/`.
 */
async function readPendingFeedback(workspacePath: string): Promise<string> {
  let feedbackFilePaths: string[] = [];
  try {
    const feedbackFiles = await Effect.runPromise(readFeedback(workspacePath));
    feedbackFilePaths = feedbackFiles.map((file) => file.path);
  } catch { /* ignore */ }

  if (feedbackFilePaths.length === 0) return '';

  const lines: string[] = [];
  lines.push(`**${feedbackFilePaths.length} feedback file(s):**`);
  lines.push('');
  const latest = feedbackFilePaths[feedbackFilePaths.length - 1];
  for (const filePath of feedbackFilePaths) {
    const marker = filePath === latest ? ' ← **latest, read this first**' : '';
    lines.push(`- \`${filePath}\`${marker}`);
  }
  lines.push('');
  lines.push(`Use your Read tool to open \`${latest}\`, read every line, then address any issues before continuing other work.`);

  return lines.join('\n');
}

const COMMENT_BODY_LIMIT = 500;
const TOTAL_CONTEXT_LIMIT = 2000;

/**
 * The trackers to try for an issue, in order. A `tracker: jira` issue uses
 * only its project's Jira tracker, so it works without a global
 * `[trackers]` section (PAN-5152). A Rally issue uses only Rally (PAN-6605). Every other issue tries the global
 * primary, then the secondary.
 */
function trackersToTry(issueId: string, trackersConfig: TrackersConfig | undefined): Array<() => IssueTracker> {
  const owner = resolveTrackerType(issueId);
  if (owner === 'rally') return [() => createRallyTrackerForIssue(issueId)];
  if (owner === 'jira') {
    const prefix = extractTeamPrefix(issueId);
    const project = issueProjectConfig(issueId);
    if (prefix && project?.tracker === 'jira') return [() => createJiraTrackerForProject(prefix, project)];
  }
  if (!trackersConfig) return [];
  const trackerTypes: TrackerType[] = [trackersConfig.primary];
  if (trackersConfig.secondary) trackerTypes.push(trackersConfig.secondary);
  return trackerTypes.map(trackerType => () => createTrackerFromConfig(trackersConfig, trackerType));
}

/**
 * Fetch tracker context (new comments + issue status) since continue file was last modified.
 * Returns a formatted markdown string for injection into the work agent prompt.
 */
export async function getTrackerContext(
  issueId: string,
  workspacePath: string,
  signal?: AbortSignal,
): Promise<string> {
  let stateMtime: Date | null = null;

  // Find continue file mtime via workspace `.pan/continue.json` first, then migration fallbacks.
  try {
    const workspaceContinuePath = getReadableWorkspacePanPaths(workspacePath).continuePath
    if (existsSync(workspaceContinuePath)) {
      stateMtime = statSync(workspaceContinuePath).mtime
    }
  } catch { /* ignore */ }

  let config: ReturnType<typeof loadConfigSync>;
  try {
    config = loadConfigSync();
  } catch {
    return '_Tracker unavailable: could not load configuration. Check tracker settings manually._';
  }

  // Try each candidate tracker until one can resolve the issue
  const candidates = trackersToTry(issueId, config.trackers);
  if (candidates.length === 0) {
    return '';
  }

  for (const makeTracker of candidates) {
    try {
      const tracker = makeTracker();

      // Fetch issue and comments in parallel
      const [issue, allComments] = await Promise.all([
        Effect.runPromise(tracker.getIssue(issueId), { signal }),
        Effect.runPromise(tracker.getComments(issueId), { signal }).catch((err: unknown) => {
          // GitLab throws NotImplementedError; treat as no comments
          if (err instanceof NotImplementedError) return [];
          throw err;
        }),
      ]);

      // Filter to comments newer than continue file mtime
      const newComments = stateMtime
        ? allComments.filter((c) => new Date(c.createdAt) > stateMtime!)
        : allComments;

      // Detect reopened: continue file exists (has completion history) but issue is open
      const isReopened =
        stateMtime !== null &&
        (issue.state === 'open' || issue.state === 'in_progress');

      // Build the section
      const lines: string[] = [];

      lines.push('## Tracker Status (Live)');
      lines.push('');

      const stateLabel = issue.rawState ?? issue.state;
      if (isReopened) {
        lines.push(
          `> **ISSUE REOPENED** — Current state: **${stateLabel}**. This issue was previously worked on. Review the tracker for new instructions before fast-pathing to done.`
        );
      } else {
        lines.push(`**Current state:** ${stateLabel}`);
      }

      // PAN-5152: Jira issues carry their title and Markdown description here (FR-7).
      // PAN-5696: both are tracker text, so they go inside the envelope.
      if (tracker.name === 'jira') {
        let issueText = `Title: ${issue.title}`;
        if (issue.description) {
          const description = issue.description.length > TOTAL_CONTEXT_LIMIT
            ? issue.description.slice(0, TOTAL_CONTEXT_LIMIT) + ' [truncated — read the full description on the tracker]'
            : issue.description;
          issueText += `\n\nDescription:\n\n${description}`;
        }
        lines.push('', buildTrackerTextEnvelope({ source: tracker.name, kind: 'issue', text: issueText }));
      }

      // PAN-5696: only comments from trusted authors reach the prompt. PAN-7937: and only words that were approved.
      const { shown, droppedCount } = commentsForPrompt(tracker.name, issueId, newComments);

      if (shown.length > 0) {
        const sinceLabel = stateMtime
          ? `since continue file was last updated (${stateMtime.toISOString().slice(0, 10)})`
          : 'all comments';
        lines.push('');
        lines.push(`**New comments ${sinceLabel}:**`);
        lines.push('');

        let totalChars = lines.join('\n').length;
        let truncatedAny = false;
        let commentsCut = false;
        const commentBlocks: string[] = [];

        for (const comment of shown) {
          let body = comment.body;
          if (body.length > COMMENT_BODY_LIMIT) {
            body = body.slice(0, COMMENT_BODY_LIMIT) + ' [truncated — read full comment on tracker]';
            truncatedAny = true;
          }

          const commentBlock = [
            ...(comment.held ? [] : [`${comment.author} (${comment.createdAt.slice(0, 10)}):`]),
            body,
            '',
          ].join('\n');

          if (totalChars + commentBlock.length > TOTAL_CONTEXT_LIMIT) {
            commentsCut = true;
            truncatedAny = true;
            break;
          }

          commentBlocks.push(commentBlock);
          totalChars += commentBlock.length;
        }

        // Truncate first, then wrap, so no slice can cut the end marker.
        if (commentBlocks.length > 0) {
          lines.push(buildTrackerTextEnvelope({ source: tracker.name, kind: 'comments', text: commentBlocks.join('\n').trimEnd() }));
        }
        if (commentsCut) lines.push('_[Additional comments truncated — check tracker for full history]_');

        if (truncatedAny) {
          lines.push('');
          lines.push(`_Check the tracker directly for full comment content: ${issue.url}_`);
        }
      } else if (stateMtime && droppedCount === 0) {
        lines.push('');
        lines.push('_No new comments since last continue file update._');
      }

      if (droppedCount > 0) {
        lines.push('');
        lines.push(droppedCommentsNotice(droppedCount));
      }

      const result = lines.join('\n').trim();
      // If only "no new comments" and not reopened, return empty to suppress the section
      if (!isReopened && newComments.length === 0 && tracker.name !== 'jira') {
        return '';
      }
      return result;
    } catch (err: unknown) {
      if (signal?.aborted) return '';
      // Issue not found in this tracker — try next
      const message = err instanceof Error ? err.message : String(err);
      if (
        message.toLowerCase().includes('not found') ||
        message.toLowerCase().includes('404') ||
        message.toLowerCase().includes('no configuration')
      ) {
        continue;
      }
      // Unexpected error (auth failure, network, etc.) — warn in prompt
      return `_Tracker unavailable: ${message}. Check tracker status and review any new comments manually._`;
    }
  }

  // No tracker resolved the issue
  return '';
}

/**
 * Read the issue's PRD draft (`.pan/drafts/<issue>.md`), the source for
 * Stitch design sections referenced in the kickoff prompt. Checks the
 * workspace's own copy first, falling back to the primary checkout's (PAN-4224:
 * complete-planning promotes onto the workspace, not the primary, but an
 * earlier unfixed run — or a monorepo where the two coincide — may have left
 * the draft in the primary instead).
 */
export async function readPlanningContext(workspacePath: string, projectRoot?: string): Promise<string | null> {
  const issueId = inferIssueIdFromWorkspace(workspacePath);
  if (!issueId) return null;

  const draftPath = resolvePlanningDraftPath(workspacePath, projectRoot ?? null, issueId);
  if (!draftPath) return null;

  try {
    return readFileSync(draftPath, 'utf-8');
  } catch { /* ignore */ }

  return null;
}

function inferIssueIdFromWorkspace(workspacePath: string): string | null {
  const base = workspacePath.split('/').pop() || '';
  const match = base.match(new RegExp(`^feature-(${RALLY_ID}|[a-z]+-\\d+)$`, 'i'));
  return match ? match[1].toUpperCase() : null;
}

/**
 * Read workspace `.pan/context.md` for Rally Features so story agents receive
 * feature-level context (child stories, description, URL).
 * Falls back to a deterministic tracker-based parent workspace lookup.
 */
export async function readFeatureContext(workspacePath: string, issueId: string): Promise<string | null> {
  const panContext = await Effect.runPromise(readWorkspaceContext(workspacePath))
  if (panContext) {
    return panContext
  }

  // Deterministic O(1) lookup: query tracker for parentRef, then load directly
  try {
    const config = loadConfigSync();
    for (const makeTracker of trackersToTry(issueId, config.trackers)) {
      try {
        const tracker = makeTracker();
        const issue = await Effect.runPromise(tracker.getIssue(issueId));
        if (issue.parentRef) {
          const projectRoot = dirname(dirname(workspacePath));
          const parentWorkspace = join(projectRoot, 'workspaces', `feature-${issue.parentRef.toLowerCase()}`);
          const parentPanContext = await Effect.runPromise(readWorkspaceContext(parentWorkspace))
          if (parentPanContext) {
            return parentPanContext
          }
        }
      } catch {
        continue;
      }
    }
  } catch {
    // tracker unavailable
  }

  return null;
}

/**
 * Synthesize and write feature context into a story workspace before
 * work-agent startup. Loads the parent feature workspace spec, extracts
 * narratives and cross-story dependency edges, and writes synthesized
 * context so the story agent has deterministic O(1) access.
 */
export async function writeStoryFeatureContext(workspacePath: string, issueId: string): Promise<void> {
  if (await Effect.runPromise(readWorkspaceContext(workspacePath))) return;

  try {
    const config = loadConfigSync();
    for (const makeTracker of trackersToTry(issueId, config.trackers)) {
      try {
        const tracker = makeTracker();
        const issue = await Effect.runPromise(tracker.getIssue(issueId));
        if (!issue.parentRef) return;

        // Load parent feature title for richer context
        let parentTitle = issue.parentRef;
        try {
          const parentIssue = await Effect.runPromise(tracker.getIssue(issue.parentRef));
          if (parentIssue.title) parentTitle = parentIssue.title;
        } catch {
          // fallback to ref
        }

        const projectRoot = dirname(dirname(workspacePath));
        const parentWorkspace = join(projectRoot, 'workspaces', `feature-${issue.parentRef.toLowerCase()}`);
        const parentPlanPath = findPlanSync(parentWorkspace);

        let contextContent = '';

        if (parentPlanPath) {
          try {
            const parentDoc = readPlanSync(parentPlanPath);
            const plan = parentDoc.plan;

            const narratives = plan.narratives;
            const narrativeSection = narratives
              ? Object.entries(narratives)
                  .filter(([, v]) => v)
                  .map(([k, v]) => `### ${k}\n${v}`)
                  .join('\n\n')
              : '';

            const edgesSection = plan.edges?.length > 0
              ? plan.edges.map(e => `- **${e.from}** ${e.type} **${e.to}**`).join('\n')
              : '';

            const storyItems = plan.items.filter(item =>
              item.title.toLowerCase().includes(issueId.toLowerCase()) ||
              item.id.toLowerCase().includes(issueId.toLowerCase()),
            );
            const itemsSection = storyItems.map(item => {
              const subItems = subItemsOf(item).map(s => `  - ${s.title} (${s.status})`).join('\n') || '';
              return `- **${item.id}**: ${item.title} (${item.status})${item.narrative?.Action ? `\n  - Action: ${item.narrative.Action}` : ''}${subItems ? `\n${subItems}` : ''}`;
            }).join('\n');

            contextContent = `# Feature Context for ${issueId}\n\n` +
              `**Parent Feature:** ${parentTitle} (${issue.parentRef})\n\n` +
              `## Plan Narratives\n${narrativeSection || '_No narratives found._'}\n\n` +
              `## Cross-Story Dependencies\n${edgesSection || '_No dependency edges found._'}\n\n` +
              `## Related Plan Items\n${itemsSection || '_No plan items found for this story._'}\n\n` +
              `---\n*Synthesized from parent feature workspace xBRIEF*\n`;
          } catch (planErr) {
            console.warn(`[writeStoryFeatureContext] Could not read parent workspace xBRIEF: ${planErr instanceof Error ? planErr.message : String(planErr)}`);
          }
        }

        const parentPanContext = await Effect.runPromise(readWorkspaceContext(parentWorkspace))
        if (parentPanContext && !contextContent) {
          contextContent = parentPanContext
        }

        if (contextContent) {
          await Effect.runPromise(writeWorkspaceContext(workspacePath, contextContent))
        }

        return;
      } catch {
        continue;
      }
    }
  } catch {
    // tracker unavailable
  }
}

/**
 * Check if planning content contains Stitch design information.
 * Returns the Stitch section if found, null otherwise.
 */
function extractStitchDesigns(stateContent: string | null): string | null {
  if (!stateContent) return null;

  // Look for Stitch-related sections in planning content
  const stitchPatterns = [
    /## UI Designs[\s\S]*?(?=\n## |$)/i,
    /### Stitch Assets[\s\S]*?(?=\n### |\n## |$)/i,
    /## Stitch[\s\S]*?(?=\n## |$)/i,
  ];

  for (const pattern of stitchPatterns) {
    const match = stateContent.match(pattern);
    if (match) {
      return match[0].trim();
    }
  }

  // Also check for Stitch project/screen IDs mentioned anywhere
  if (
    stateContent.includes('Stitch') &&
    (stateContent.includes('Project ID') || stateContent.includes('Screen ID'))
  ) {
    const lines = stateContent.split('\n');
    const stitchLines: string[] = [];
    let inStitchSection = false;

    for (const line of lines) {
      if (line.toLowerCase().includes('stitch')) {
        inStitchSection = true;
      }
      if (inStitchSection) {
        stitchLines.push(line);
        if (line.trim() === '' && stitchLines.length > 3) {
          break;
        }
      }
    }

    if (stitchLines.length > 0) {
      return stitchLines.join('\n').trim();
    }
  }

  return null;
}

/**
 * Generate polyrepo context section if applicable.
 */
export function buildPolyrepoContext(issueId: string, workspacePath: string): string {
  const projectConfig = issueProjectConfig(issueId);

  if (
    !projectConfig?.workspace?.type ||
    projectConfig.workspace.type !== 'polyrepo' ||
    !projectConfig.workspace.repos
  ) {
    return '';
  }

  const wsConfig = projectConfig.workspace;
  // repos is guaranteed non-null by the guard above (!projectConfig.workspace.repos returns early)
  const repos = wsConfig.repos!;

  // In progressive mode, only show repos that exist in the workspace
  const isProgressive = wsConfig.progressive && wsConfig.always_include;
  let visibleRepos: typeof repos = repos;

  if (isProgressive) {
    // Check which repos actually exist in the workspace
    const existingRepos = readdirSync(workspacePath).filter(f => {
      const fullPath = join(workspacePath, f);
      return f !== '.claude' && f !== '.pan' && existsSync(fullPath);
    });
    visibleRepos = repos.filter(r => existingRepos.includes(r.name));
  }

  const lines: string[] = [
    '## Project Structure (Polyrepo)',
    '',
    '**IMPORTANT:** This project uses a **polyrepo** structure. The workspace root is NOT a git repository.',
    'Each subdirectory is a separate git worktree:',
    '',
    '| Directory | Purpose |',
    '|-----------|---------|',
  ];

  for (const repo of visibleRepos) {
    const notes: string[] = [];
    if (repo.readonly) notes.push('readonly');
    if (repo.link_type === 'symlink') notes.push('symlink');
    const noteStr = notes.length > 0 ? ` (${notes.join(', ')})` : '';
    lines.push(`| \`${repo.name}/\` | ${repo.path}${noteStr} |`);
  }

  lines.push('');
  lines.push('**Git operations:**');
  lines.push(
    '- Run `git status`, `git log`, etc. INSIDE the subdirectories (e.g., `cd fe && git status`)'
  );
  lines.push(
    `- The workspace root (\`${workspacePath}\`) has no \`.git\` directory`
  );
  lines.push(
    `- Each subdirectory has its own branch: \`${repos[0]?.branch_prefix || 'feature/'}${issueId.toLowerCase()}\``
  );

  // Add PR target info if specified
  const prTargets = new Set<string>();
  for (const repo of visibleRepos) {
    const prTarget = repo.pr_target || wsConfig.pr_target;
    if (prTarget) prTargets.add(prTarget);
  }
  if (prTargets.size > 0) {
    lines.push('');
    lines.push(`**PR target branch:** \`${[...prTargets].join('` or `')}\` (NOT main/master)`);
  }

  lines.push('');
  lines.push('## Creating a New Deliverable Repository');
  lines.push('');
  lines.push('If this issue requires a repository that is not listed above, register it before writing or committing code:');
  lines.push('');
  lines.push('```bash');
  lines.push(`pan workspace add-repo ${issueId.toLowerCase()} --new <git-url>`);
  lines.push('```');
  lines.push('');
  lines.push('This creates the issue feature branch and adds the repo to review, inspection, and merge.');
  lines.push('Do not clone an unregistered repo into the workspace or push deliverable code to its main branch.');

  // Progressive workspace: add instructions for adding configured repos
  if (isProgressive) {
    lines.push('');
    lines.push('## Adding Repositories');
    lines.push('');
    lines.push('This is a **progressive** workspace. Only essential repos are included.');
    lines.push('Use the `/workspace-add-repo` skill to add more repos when needed:');
    lines.push('');
    lines.push('```bash');
    lines.push(`pan workspace add-repo ${issueId.toLowerCase()} <repo-name> [repo-name...]`);
    lines.push('# Or add all repos in a group:');
    lines.push(`pan workspace add-repo ${issueId.toLowerCase()} --group <group-name>`);
    lines.push('```');
    lines.push('');
    lines.push('Available repos not yet in workspace:');

    const existingRepoNames = visibleRepos.map(r => r.name);
    const missingRepos = repos.filter(r => !existingRepoNames.includes(r.name));

    for (const repo of missingRepos) {
      const notes: string[] = [];
      if (repo.readonly) notes.push('readonly');
      if (repo.link_type === 'symlink') notes.push('symlink');
      const noteStr = notes.length > 0 ? ` (${notes.join(', ')})` : '';
      lines.push(`- \`${repo.name}\`${noteStr} — ${repo.path}`);
    }

    // List readonly/symlink repos
    const readonlyRepos = visibleRepos.filter(r => r.readonly || r.link_type === 'symlink');
    if (readonlyRepos.length > 0) {
      lines.push('');
      lines.push('**Readonly repos** (do NOT commit changes):');
      for (const repo of readonlyRepos) {
        lines.push(`- \`${repo.name}/\` — ${repo.path}`);
      }
    }
  }

  lines.push('');

  return lines.join('\n');
}
