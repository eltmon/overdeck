import { materializeMuseContext } from '../runtimes/muse-context.js';
import { getPrimeAgentLauncherFields } from '../prime-agent/launcher-fields.js';
import { hostTransportFor } from '../runtimes/host-transport.js';
import { compareEffort, type EffortLevel } from '@overdeck/contracts';
import { resolveEffort } from '../agents/resolve-effort.js';
/**
 * Spawn Planning Session — background workspace + agent setup
 *
 * Extracted from the old Express /api/issues/:id/start-planning handler.
 * Creates workspace, writes planning prompt, and launches the planning agent's
 * pane through the host's terminal backend (`launchAgentPane`, PAN-3960).
 * Used by both the dashboard route and CLI.
 *
 * This runs as a background task after the API responds — the UI shows
 * "Waiting for session to start..." until the pane is ready.
 */

import { existsSync, realpathSync } from 'node:fs';
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { Effect } from 'effect';
import { requireStartableIssue } from '../issue-home.js';
import { issueProjectConfig } from '../issue-project-path.js';
import { findProjectByPath } from '../projects.js';
import {
  closeAgentPane,
  keepTmuxSessionOpen,
  launchAgentPane,
  prepareTmuxServer,
  resolveLaunchBackend,
} from '../terminal-backends/launch.js';
import type { AgentPaneRef } from '../terminal-backends/types.js';
import { createWorkspace } from '../workspace-manager.js';
import { workspaceNeedsSetup } from '../workspace-manager/setup-marker.js';
import { prepareTicketsWorkspace } from '../workspace-manager/tickets-workspace.js';
import { renderPrompt } from '../cloister/prompts.js';
import { nextPartPromptSection } from './next-part.js';
import { planNeedsNumberedItems } from '../projects/plan-place.js';
import { expandHome } from '../projects/path-containment.js';
import { isPlainFolderIssue, isPlainFolderProject } from '../projects/plain-folder.js';
import { deliverInitialPromptWithRetry, getAgentRuntimeBaseCommand, getProviderExportsForModel, retrieveSpawnTimeMemoryContext, roleAgentDefinitionPath, saveAgentStateSync, getAgentState } from '../agents.js';
import { claudeSystemPromptFiles, getAcpLauncherFields, getCodexLauncherFields, getKimiCodeLauncherFields, getOhmypiLauncherFields, getProviderAuthMode } from '../agents/runtime-command.js';
import { loadConfigSync, resolveModel } from '../config-yaml.js';
import { resolveHarness } from '../harness-resolve.js';
import { prepareHarnessLaunch } from '../harness-binary.js';
import { launchModelId } from '../model-validation.js';
import { getHarnessBehavior } from '../runtimes/behavior.js';
import { launchAndCaptureManagedKimiSession } from '../runtimes/kimi-code.js';
import type { RuntimeName } from '../runtimes/types.js';
import { generateLauncherScript } from '../launcher-generator.js';
import { launchWorkspaceEnv } from '../fleet/owner-restrict.js';
import { prepareCodexOverdeckMcp, prepareAgentLaunchAccess } from '../mcp/agent-injection.js';
import { BLANKED_PROVIDER_ENV } from '../child-env.js';
import { ensureWorkspacePanDir, getWorkspacePanPaths, writeWorkspaceContext } from '../pan-dir/index.js';
import { resolvePlanningDraftPath } from '../pan-dir/drafts.js';
import { claudeGlobalContextFile, workspaceContextFile } from '../context-layers/layers.js';
import { ensureSessionContextBriefingFile } from '../briefing-freshness.js';
import {
  readAutoSpawnOnFinalizeFlagAsync,
  writeAutoSpawnOnFinalizeFlag,
} from './auto-spawn-consent.js';
import { writeLauncherScriptAtomic } from '../agents/launcher-write.js';
import { clearReadySignal } from '../agents/identity.js';
import { commentsForPrompt } from '../tracker/foreign-comments.js';
import { buildTrackerTextEnvelope, droppedCommentsNotice } from '../tracker/untrusted-text.js';
import { hasRegisteredMembers, resolveIssueHome, resolveIssueMembers } from '../workspace-manager/issue-members.js';
import { homeWorkspacePath } from '../workspace-manager/issue-members.js';
import { resolveWorkspaceRepoRoots } from '../project-repos.js';
export {
  autoSpawnOnFinalizeFlagPath,
  claimAutoSpawnConsentForWorkStart,
  completeAutoSpawnConsentClaim,
  readAutoSpawnConsentWorkModel,
  readAutoSpawnOnFinalizeFlagAsync,
  releaseAutoSpawnConsentClaim,
  withAutoSpawnConsentClaim,
  writeAutoSpawnOnFinalizeFlag,
} from './auto-spawn-consent.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));

/**
 * Decide whether finalizing planning should auto-spawn the work agent. An
 * explicit request value always wins (`true`/`false`); otherwise fall back to
 * the persisted launch-time --auto-start flag. This keeps every finalize path —
 * the CLI `pan plan finalize`, the dashboard Done button, and host
 * auto-finalize — consistent with how the session was launched.
 */
export async function resolveAutoSpawnOnFinalize(requestedAutoSpawn: unknown, issueId: string): Promise<boolean> {
  if (requestedAutoSpawn === true || requestedAutoSpawn === false) {
    // No options: writeAutoSpawnOnFinalizeFlag preserves the current generation's
    // workModel (PAN-3022) — this rewrite is about the auto-spawn boolean only.
    await writeAutoSpawnOnFinalizeFlag(issueId, requestedAutoSpawn);
    return requestedAutoSpawn;
  }
  return readAutoSpawnOnFinalizeFlagAsync(issueId);
}

async function getPackageVersion(): Promise<string> {
  try {
    const pkgPath = resolve(__dirname, '../../../package.json');
    const pkgRaw = await readFile(pkgPath, 'utf-8');
    const pkg = JSON.parse(pkgRaw) as { version: string };
    return pkg.version;
  } catch {
    return '0.0.0';
  }
}

const execAsync = promisify(exec);

// ─── Types ───────────────────────────────────────────────────────────────────

export interface PlanningIssue {
  id: string;
  identifier: string;
  title: string;
  description: string;
  url: string;
  source: 'linear' | 'github' | 'rally' | 'jira';
  /** `authorAssociation` uses GitHub's vocabulary; only trusted authors reach the prompt (PAN-5696). */
  comments?: Array<{ id: string | number; author: string; body: string; createdAt: string; authorAssociation?: string }>;
  /** Rally artifact type (e.g. "PortfolioItem/Feature") */
  artifactType?: string;
  /** Child stories for Rally Features */
  childStories?: Array<{ ref: string; title: string; status: string; description: string }>;
}

/** Progress event emitted during planning session setup. */
export interface PlanningProgress {
  step: number;
  total: number;
  label: string;
  detail: string;
  status: 'active' | 'complete' | 'error';
}

export interface SpawnPlanningOptions {
  issue: PlanningIssue;
  workspacePath: string;
  projectPath: string;
  sessionName: string;
  workspaceLocation: 'local' | 'remote';
  startDocker?: boolean;
  shadowMode?: boolean;
  /** Optional model override — if omitted, roles.plan.model is used. */
  model?: string;
  /** Optional harness override (PAN-636). */
  harness?: RuntimeName;
  /** Optional effort level — controls how thorough the planning agent is. */
  effort?: EffortLevel;
  /** Non-interactive planning: choose defensible defaults and record inferred choices. */
  auto?: boolean;
  /** Add the adversarial pre-finalize probe pass to the planning prompt. */
  probe?: boolean;
  /** Automatically start the work agent after finalize; stamped by trusted callers only. */
  autoSpawnOnFinalize?: boolean;
  /** Operator-chosen work-agent model (PAN-2997/PAN-3022), stored on the auto-start consent. */
  workModel?: string;
  /** PAN-5498: the operator confirmed `pan start --host`; stored on the auto-start consent. */
  hostOverride?: boolean;
  /** Origin token for the planning agent state. */
  startedBy: string;
  /** Optional callback for streaming progress events to the client. */
  onProgress?: (event: PlanningProgress) => void;
}

export interface SpawnPlanningResult {
  success: boolean;
  error?: string;
}

export interface PlanningAgentStateInput {
  sessionName: string;
  issueId: string;
  workspacePath: string;
  model: string;
  harness: RuntimeName;
  workspaceLocation: 'local' | 'remote';
  auto?: boolean;
  autoSpawnOnFinalize?: boolean;
  startedBy: string;
  startedAt?: string;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Env vars stripped from the tmux server's global environment before a planning
 * launch on tmux. The tmux server inherits the dashboard's process.env (which
 * includes all of .overdeck.env), but agents should only receive the
 * explicitly-passed provider-specific vars. Applied by `prepareTmuxServer`,
 * which is a no-op on Herdr.
 */
const PLANNING_TMUX_GLOBAL_ENV_TO_UNSET = [
  'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT',
  'OPENAI_API_KEY', 'LINEAR_API_KEY', 'GITHUB_TOKEN',
  'HUME_API_KEY', 'KIMI_API_KEY', 'KIMI_CODING_API_KEY', 'GOOGLE_API_KEY',
  'MINIMAX_API_KEY', 'ZAI_API_KEY', 'MIMO_API_KEY',
  'OPENROUTER_API_KEY', 'NOUS_API_KEY', 'DASHSCOPE_API_KEY',
] as const;

// ─── Planning prompt builder ─────────────────────────────────────────────────

/**
 * Read the plan role definition and strip its YAML frontmatter. Harnesses
 * without an agent-definition channel (everything but claude-code) never see
 * `roles/plan.md`, so the role body is inlined into the planning message as
 * the ROLE_INSTRUCTIONS template var.
 */
async function readRoleInstructionsBody(): Promise<string> {
  const raw = await readFile(roleAgentDefinitionPath('plan'), 'utf-8');
  const match = raw.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
  return (match ? raw.slice(match[0].length) : raw).trim();
}

export async function buildPlanningPrompt(issue: PlanningIssue, workspacePath: string, planningModel: string, effort?: EffortLevel, auto = false, probe = false, memoryContext = '', harness?: RuntimeName): Promise<string> {
  const issueLower = issue.identifier.toLowerCase();
  const version = await getPackageVersion();
  if (!planningModel) throw new Error('buildPlanningPrompt: planningModel is required (resolved by roles.plan.model)');
  const modelAuthor = `agent:${planningModel}`;
  const roleInstructions = harness && harness !== 'claude-code'
    ? await readRoleInstructionsBody()
    : '';

  // Build comments section. PAN-5696: only trusted authors' comments, inside
  // the untrusted-data envelope, with a count of the comments left out.
  // PAN-7937: a comment that was not approved is one line.
  let commentsSection = '';
  const { shown, droppedCount } = commentsForPrompt(issue.source, issue.identifier, issue.comments ?? []);
  if (shown.length > 0 || droppedCount > 0) {
    const parts = ['\n## Issue Comments\n'];
    if (shown.length > 0) {
      const commentLines = [...shown]
        .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime())
        .map(c => {
          if (c.held) return c.body;
          const date = c.createdAt.slice(0, 10);
          const body = c.body.length > 2000 ? c.body.slice(0, 2000) + ' [truncated]' : c.body;
          return `### ${c.author} (${date}):\n${body}`;
        });
      parts.push(
        'Read these comments for context, decisions and references to previous work.\n',
        buildTrackerTextEnvelope({ source: issue.source, kind: 'comments', text: commentLines.join('\n\n---\n\n') }),
      );
    }
    if (droppedCount > 0) parts.push(droppedCommentsNotice(droppedCount));
    commentsSection = `${parts.join('\n')}\n`;
  }

  // PAN-6944: a spanning issue plans in its pinned home and lists its ready
  // member keys; the umbrella (wrapper) section never applies to it.
  const spanning = hasRegisteredMembers(issue.identifier);
  const projectConfig = spanning ? resolveIssueHome(issue.identifier).config : issueProjectConfig(issue.identifier);
  let projectStructureSection = spanning ? buildMemberProjectsSection(issue.identifier, workspacePath) : '';
  if (!spanning && projectConfig?.workspace?.type === 'polyrepo' && projectConfig.workspace.repos) {
    const repos = projectConfig.workspace.repos;
    projectStructureSection = `
## Project Structure (Polyrepo)

**IMPORTANT:** This project uses a **polyrepo** structure. The workspace root is NOT a git repository.
Each subdirectory is a separate git worktree:

| Directory | Purpose |
|-----------|---------|
${repos.map((r: any) => `| \`${r.name}/\` | Git worktree for ${r.path} |`).join('\n')}

**Git operations:**
- Run \`git status\`, \`git log\`, etc. INSIDE the subdirectories (e.g., \`cd fe && git status\`)
- The workspace root (\`${workspacePath}\`) has no \`.git\` directory
- Each subdirectory has its own branch: \`${repos[0]?.branch_prefix || 'feature/'}${issueLower}\`

`;
  } else if (!spanning && projectConfig && isPlainFolderProject(projectConfig)) {
    projectStructureSection = `
## Folder without Git

**IMPORTANT:** This project is a folder without Git, so there is no branch, no commit and no worktree.

- The project's files are in \`${expandHome(projectConfig.path)}\`. Read them there. Your directory (\`${workspacePath}\`) holds only the plan.
- Run no \`git\` command and commit nothing. Skip every instruction in this prompt and in your role instructions that needs a branch, a commit or a base branch.
- Write \`"gitState": null\` in \`.overdeck/continue.json\`.
- Set no \`metadata.scenario\` and no \`plan.metadata.workflow\`: finalize reads both from Git.
- Building waits until the folder is a Git repository. Do not plan that step as an item unless the issue asks for it.

`;
  }

  // Build child stories section for Rally Features
  let childStoriesSection = '';
  if (issue.childStories && issue.childStories.length > 0) {
    const storyLines = issue.childStories.map(
      (s) => `- ${s.ref}: ${s.title} (status: ${s.status})\n  ${s.description || ''}`.trim(),
    );
    const storiesEnvelope = buildTrackerTextEnvelope({ source: issue.source, kind: 'child-stories', text: storyLines.join('\n\n') });
    childStoriesSection = `\n## Child Stories\n\n**This Rally Feature has ${issue.childStories.length} child story(ies).** Reference these existing stories during planning — do NOT create new ones.\n\n${storiesEnvelope}\n\n**Cross-story dependencies:** If any child story must be completed before another, encode this as a \\\`blocks\\\` edge in the xBRIEF plan between the corresponding items. Use \\\`informs\\\` for softer ordering hints.\n`;
  }

  const deepEffort = effort !== undefined && compareEffort(effort, 'high') >= 0;
  const effortSection = effort === 'low' ? `
## Planning Effort: Low (Quick Planning)

**The user has requested LOW effort planning.** Be concise and fast:
- Focus on the most critical decisions only
- Keep the task list tight: the low end of the table in "Task Granularity"
- Skip deep exploration; read only the directly relevant files
- Ask only essential clarifying questions

` : deepEffort ? `
## Planning Effort: ${effort!.charAt(0).toUpperCase()}${effort!.slice(1)} (Deep Analysis)

**The user has requested ${effort!.toUpperCase()} effort planning.** Be exceptionally thorough:
- Explore more of the codebase before concluding — check adjacent files, not just the obvious ones
- Identify edge cases, potential failure modes, and risks
- Consider multiple implementation approaches and explain tradeoffs; in the PRD, keep only the chosen one and the reason
- Ask more clarifying questions when scope is ambiguous
- Size the items by the change, as "Task Granularity" says: more effort means a better plan, not more items and not a longer PRD

` : '';

  // Canonical PRD reference: the draft lives at `.pan/drafts/<issue-lower>.md`,
  // checked in the workspace's own plan home first (where the running agent's
  // own draft lands) and falling back to the primary checkout (a draft an
  // earlier run already promoted there). Reference it — never inline it; the
  // role instructions tell the agent to read it.
  const prdPath = resolvePlanningDraftPath(workspacePath, projectConfig?.path ?? null, issue.identifier);
  const prdExists = prdPath !== null;
  const prdReferences = prdExists
    ? `,\n      { "uri": "${prdPath}", "label": "PRD draft (.pan/drafts/${issueLower}.md)", "type": "prd" }`
    : '';
  const prdDraftLine = prdExists
    ? `- **PRD draft:** ${prdPath}\n`
    : '';

  const autoSection = auto ? `
## Auto Planning Mode

The user invoked \`pan plan --auto\`. Complete planning end-to-end without asking the user questions or waiting for interactive confirmation.

- Do not use AskUserQuestion.
- When normal planning would ask a question, choose the most defensible default and record it in \`plan.autoDecisions[]\` as \`{ "summary": "...", "rationale": "..." }\`.
- If the issue body, PRD, or comments list options and name a recommended/default/smallest acceptable option, choose that option and record it in \`plan.autoDecisions[]\`; do not ask the operator to choose among already-documented options.
- Halt only for a genuine contradiction between authoritative inputs, such as the issue body requiring one behavior while a linked PRD requires the opposite. If that happens, write the contradiction into continue.json hazards and stop with a clear escalation message so the dashboard surfaces it.
- Still produce the same complete xBRIEF via \`pan plan finalize\` when no contradiction exists.
` : '';

  const probeSection = probe || deepEffort ? `
## Probe Pass (required before finalize)

After drafting the xBRIEF and BEFORE running \`pan plan finalize\`, attack your own plan:
- For each item: what hidden assumption would make this item wrong? Name it or clear it.
- Which item could produce two very different diffs that both look "done"? Tighten its
  ACs or set requiresInspection: true.
- What input, state, or failure mode does no item handle? Add an item or a NonGoals line.
- Which edge is missing (output→input you assumed implicitly)? Add it.

Record every probe finding you acted on in continue.json decisions[] (prefix "PROBE:").
If the probe pass changes nothing at all, record one decision: "PROBE: no findings".
` : '';

  return await Effect.runPromise(renderPrompt({
    name: 'planning',
    vars: {
      ISSUE_ID: issue.identifier,
      ISSUE_ID_LOWER: issueLower,
      ISSUE_TITLE: issue.title,
      ISSUE_URL: issue.url,
      // PAN-5696: the description is tracker text, so it goes inside the envelope.
      ISSUE_DESCRIPTION: issue.description
        ? buildTrackerTextEnvelope({ source: issue.source, kind: 'issue-description', text: issue.description })
        : 'No description provided',
      VERSION: version,
      MODEL_AUTHOR: modelAuthor,
      COMMENTS_SECTION: commentsSection,
      CHILD_STORIES_SECTION: childStoriesSection,
      PROJECT_STRUCTURE_SECTION: projectStructureSection,
      NEXT_PART_SECTION: nextPartPromptSection(workspacePath),
      EFFORT_SECTION: effortSection,
      AUTO_SECTION: autoSection,
      PROBE_SECTION: probeSection,
      PRD_REFERENCES: prdReferences,
      PRD_DRAFT_LINE: prdDraftLine,
      MEMORY_CONTEXT: memoryContext,
      ROLE_INSTRUCTIONS: roleInstructions,
      PRIVATE_TICKET: planNeedsNumberedItems(issue.identifier),
    },
  }));
}

/**
 * PAN-6944: the planner's "Member projects" section for a spanning issue: the
 * ready member keys in record order (home first) with their worktrees, and the
 * rules the finalize lint enforces on `plan.memberProjects` and item `repo`.
 */
export function buildMemberProjectsSection(issueId: string, workspacePath: string): string {
  const ready = (resolveIssueMembers(issueId) ?? []).filter((member) => member.entry.state === 'ready');
  const roots = new Map(resolveWorkspaceRepoRoots(issueId, workspacePath).map((root) => [root.repoKey, root]));
  const keys = ready.map((member) => `\`${member.key}\``).join(', ');
  const rows = ready.map((member) => {
    const root = roots.get(member.key);
    return `| \`${member.key}\`${member.isHome ? ' (home)' : ''} | \`${root?.dir ?? '(missing)'}\` | \`${root?.sourceBranch ?? ''}\` |`;
  });
  return `
## Member projects

This issue spans registered projects. Its home is \`${resolveIssueHome(issueId).key}\`: the PRD, the plan and this conversation live in the home workspace (\`${workspacePath}\`). Each member is a separate git worktree:

| Key | Worktree | Branch |
|-----|----------|--------|
${rows.join('\n')}

- Set \`plan.memberProjects\` to exactly these keys, in this order: ${keys}.
- Every actionable item must set \`repo\` to one of these keys, and every key needs at least one actionable item.
- Split work touching two repos into two items joined by a \`blocks\` edge. Acceptance criteria inherit their parent item's \`repo\`.
- Run git inside each member's worktree, never in another project's registered checkout.

`;
}

/**
 * Write workspace `.pan/context.md` for Rally Features so story work agents can
 * reference feature-level context (child stories, description, URL).
 */
async function claudePlanningSystemPromptFiles(workspacePath: string, harness: RuntimeName): Promise<string[]> {
  return claudeSystemPromptFiles(workspacePath, harness);
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

export async function writeFeatureContext(workspacePath: string, issue: PlanningIssue): Promise<void> {
  if (!issue.artifactType?.includes('PortfolioItem')) return;
  const childStoriesSection = issue.childStories && issue.childStories.length > 0
    ? issue.childStories.map(s =>
        `${s.ref}: ${s.title}\nStatus: ${s.status}\nDescription: ${s.description || '(none)'}`
      ).join('\n\n')
    : '';
  await Effect.runPromise(writeWorkspaceContext(
    workspacePath,
    `# Feature Context: ${issue.identifier}\n\n` +
      `**URL:** ${issue.url}\n\n` +
      // PAN-5696: tracker text (title and description) goes inside the untrusted-data envelope.
      `## Title and Description\n${buildTrackerTextEnvelope({ source: issue.source, kind: 'issue', text: `Title: ${issue.title}\n\nDescription:\n\n${issue.description || 'No description provided.'}` })}\n\n` +
      `## Child Stories\n${childStoriesSection ? buildTrackerTextEnvelope({ source: issue.source, kind: 'child-stories', text: childStoriesSection }) : '_No child stories found._'}\n\n` +
      `---\n` +
      `*This file is auto-generated for story-level workspaces to reference.*\n`,
  ));
}

export async function resolvePlanningSessionHarness(planningModel: string, explicit?: RuntimeName): Promise<RuntimeName> {
  return resolveHarness({ explicit, role: 'plan', model: planningModel });
}

export function buildPlanningSessionEnv(startedBy: string): Record<string, string> {
  return { ...BLANKED_PROVIDER_ENV, TERM: 'xterm-256color', OVERDECK_AGENT_STARTED_BY: startedBy };
}

// ─── Main spawn function ─────────────────────────────────────────────────────

/**
 * Spawn a planning agent session in the background.
 *
 * Creates workspace (if needed), writes planning prompt, and launches the
 * planning agent through `launchAgentPane` on the host's terminal backend — a
 * Herdr pane on a Herdr host, a tmux session on a tmux host — stamped with the
 * `issue`, `role=plan`, `harness`, `model` tokens (PAN-3960). The agent state
 * directory at ~/.overdeck/agents/<sessionName>/
 * must already exist with a preliminary state.json (status: 'starting').
 *
 * This function is designed to run as fire-and-forget after the API response
 * is sent. It updates agent state to 'running' on success or 'failed' on error.
 */
export async function spawnPlanningSession(opts: SpawnPlanningOptions): Promise<SpawnPlanningResult> {
  const { assertIssueOurs } = await import('../projects/responsible.js');
  assertIssueOurs(opts.issue.identifier, 'plan');
  // PAN-6068: hold the start claim for the whole launch, so the deacon's
  // stuck-launch settle (dead-agent-settle.ts) sees a planning launch that is
  // slow (workspace, stack) as in flight while this process lives. Best-effort:
  // a claim another start holds does not refuse the launch, as before.
  const { claimAgentStart } = await import('../agents/start-claim.js');
  const startClaim = await claimAgentStart(opts.sessionName).catch(() => null);
  try {
    return await spawnClaimedPlanningSession(opts);
  } finally {
    await startClaim?.release().catch(() => undefined);
  }
}

async function spawnClaimedPlanningSession(opts: SpawnPlanningOptions): Promise<SpawnPlanningResult> {
  const { issue, workspacePath, projectPath, sessionName, workspaceLocation, startDocker, shadowMode, model: modelOverride, effort, auto, probe, autoSpawnOnFinalize, workModel, hostOverride, startedBy, onProgress } = opts;
  const issueLower = issue.identifier.toLowerCase();
  const agentStateDir = join(homedir(), '.overdeck', 'agents', sessionName);

  const TOTAL_STEPS = 5;
  const progress = (step: number, label: string, detail: string, status: 'active' | 'complete' | 'error' = 'active') => {
    onProgress?.({ step, total: TOTAL_STEPS, label, detail, status });
  };

  try {
    requireStartableIssue(issue.identifier);
    await writeAutoSpawnOnFinalizeFlag(issue.identifier, autoSpawnOnFinalize === true, {
      workModel: workModel ?? null,
      workspaceLocation,
      // A new planning cycle without --host clears an override an earlier cycle recorded.
      hostOverride: hostOverride === true ? true : null,
    });
    console.log(`[start-planning] Background setup starting for ${issue.identifier}`);

    // ── Step 1: Create workspace if needed ─────────────────────────────────
    progress(1, 'Creating workspace', `${issueLower} on ${projectPath.split('/').pop() || 'project'}`);

    // PAN-4171: a worktree whose setup never finished is not created; createWorkspace resumes its setup.
    // PAN-8091: nor is a folder with only plan files, from a project that was no repository then.
    const plainFolder = isPlainFolderIssue(issue.identifier);
    let workspaceCreated = plainFolder || !workspaceNeedsSetup(workspacePath);
    if (plainFolder) {
      await mkdir(workspacePath, { recursive: true });
      await prepareTicketsWorkspace(issue.identifier, workspacePath);
    }

    if (!workspaceCreated) {
      try {
        const projectConfig = findProjectByPath(projectPath) || issueProjectConfig(issue.identifier);
        if (projectConfig?.workspace) {
          // Use library directly for real-time progress streaming
          console.log(`[start-planning] Creating workspace via library for ${issue.identifier}, projectConfig=${projectConfig.name}`);
          const wsResult = await createWorkspace({
            projectConfig,
            featureName: issueLower,
            startDocker,
            onProgress: (event) => {
              console.log(`[start-planning] Workspace progress: ${event.label} — ${event.detail} [${event.status}]`);
              // Forward workspace sub-step progress as step 1 sub-step events
              progress(1, event.label, event.detail, event.status);
            },
          });
          console.log(`[start-planning] Workspace result: success=${wsResult.success}, steps=${wsResult.steps.length}, errors=${wsResult.errors.length}`);
          if (wsResult.errors.length > 0) {
            console.error(`[start-planning] Workspace errors:`, wsResult.errors);
          }
          if (!wsResult.success) {
            throw new Error(wsResult.errors.join('; '));
          }
        } else {
          // Fallback: use CLI for projects without workspace config
          const dockerFlag = startDocker ? ' --docker' : '';
          const locationFlag = workspaceLocation === 'remote' ? ' --remote' : ' --local';
          const createCmd = `pan workspace create ${issue.identifier}${locationFlag}${dockerFlag}`;
          console.log(`[start-planning] Creating workspace via CLI: ${createCmd}`);
          await execAsync(createCmd, {
            cwd: projectPath,
            encoding: 'utf-8',
            timeout: startDocker ? 300000 : 120000,
          });
        }
        workspaceCreated = true;
        console.log(`[start-planning] Workspace created successfully`);
      } catch (err: any) {
        // CRITICAL: workspace MUST exist for local planning. If creation failed,
        // abort — never fall back to project root, which causes beads and planning
        // artifacts to land in the wrong place (PAN-358).
        const errorMsg = `Workspace creation failed: ${err.message}`;
        console.error(`[start-planning] ABORTING: ${errorMsg}`);
        progress(1, 'Creating workspace', errorMsg, 'error');
        const existingErrState = getAgentState(sessionName);
        if (existingErrState) saveAgentStateSync({ ...existingErrState, status: 'error' });
        // PAN-5498: a failed --host start must not leave its host override for a later finalize.
        if (hostOverride === true) {
          await writeAutoSpawnOnFinalizeFlag(issue.identifier, autoSpawnOnFinalize === true, { hostOverride: null })
            .catch((clearErr) => console.warn(`[start-planning] Could not clear the ${issue.identifier} host override: ${clearErr instanceof Error ? clearErr.message : String(clearErr)}`));
        }
        return { success: false, error: errorMsg };
      }
    }

    progress(1, 'Creating workspace', workspaceCreated ? 'Workspace ready' : 'Already exists', 'complete');

    // PAN-6944: after creation attached any members, a spanning issue's planning
    // conversation must run in its pinned home workspace.
    if (hasRegisteredMembers(issue.identifier)) {
      const homeWs = homeWorkspacePath(resolveIssueHome(issue.identifier).config, issue.identifier);
      const canonical = (path: string) => { try { return realpathSync(path); } catch { return resolve(path); } };
      if (canonical(homeWs) !== canonical(workspacePath)) {
        throw new Error(`${issue.identifier} spans registered projects, so it plans in its home workspace ${homeWs}, not ${workspacePath}`);
      }
      // Interactive and route planning never reach spawnRun's admission; refuse a member still preparing here too.
      await (await import('../agents/spawn-admission.js')).assertMembersReady(issue.identifier, 'plan');
    }

    // ── Step 2: Prepare planning environment ──────────────────────────────
    progress(2, 'Preparing planning environment', '.overdeck/ workspace artifacts');

    // Close an existing planning pane or session if any
    await closeAgentPane(sessionName);

    const workspacePanPaths = await Effect.runPromise(ensureWorkspacePanDir(workspacePath));
    await Promise.all(
      ['transcripts', 'discussions', 'notes'].map((subdir) =>
        mkdir(join(workspacePanPaths.panDir, subdir), { recursive: true }),
      ),
    );

    if (existsSync(workspacePanPaths.continuePath)) {
      console.log('[start-planning] Clearing stale .overdeck/continue.json');
      await rm(workspacePanPaths.continuePath, { force: true });
    }

    // Initialize Shadow Engineering if enabled
    if (shadowMode) {
      const inferencePath = join(workspacePanPaths.panDir, 'INFERENCE.md');
      if (!existsSync(inferencePath)) {
        await writeFile(inferencePath,
          `# Inference Document - ${issue.identifier.toUpperCase()}\n\n*This document is maintained by the Shadow Engineering Monitoring Agent.*\n\n## Status\n\nAwaiting initial artifact analysis.\n`,
          'utf-8',
        );
        console.log(`[start-planning] Shadow Engineering: Initialized INFERENCE.md`);
      }
    }

    progress(2, 'Preparing planning environment', 'Environment ready', 'complete');

    // ── Step 3: Load specs & PRDs ────────────────────────────────────────
    progress(3, 'Loading specs & PRDs', `Searching for ${issue.identifier} specs`);

    // Determine planning model — explicit override takes precedence over role routing.
    // PAN-1048 R1: resolveModel must NOT be wrapped in try/catch with a silent
    // fallback. If the user's roles.plan.model points at a missing workhorse
    // slot, an unknown model id, or a chained reference we can't dereference,
    // we want spawn to fail loudly with the precise error so the operator can
    // fix their config. The previous fallback to claude-opus-4-7 hid those
    // bugs and silently overrode their explicit configuration.
    let settingsModel: string;
    let modelSource: string;
    if (modelOverride) {
      settingsModel = modelOverride;
      modelSource = 'modelOverride';
    } else {
      settingsModel = resolveModel('plan', undefined, loadConfigSync().config, `plan:${issue.identifier}`);
      modelSource = 'roles.plan.model';
      console.log(`[start-planning] Model resolution for role=plan: model=${settingsModel} source=${modelSource}`);
    }
    const planningModel = launchModelId(settingsModel); // PAN-8044: settingsModel already holds the override
    const effectiveHarness = await resolvePlanningSessionHarness(planningModel, opts.harness);
    const harnessLaunch = await prepareHarnessLaunch(effectiveHarness, { model: planningModel });
    console.log(`[start-planning] Final planning model: ${planningModel} (override=${modelOverride || '(none)'} settings=${settingsModel} source=${modelSource}) harness=${effectiveHarness}`);

    const resolvedEffort = resolveEffort({ explicit: effort, role: 'plan', issueId: issue.identifier, model: planningModel, harness: effectiveHarness });
    if (resolvedEffort.warning) console.warn(`[start-planning] ${resolvedEffort.warning}`);
    console.log(`[start-planning] Effort resolution for role=plan: effort=${resolvedEffort.effort} source=${resolvedEffort.source}`);

    progress(3, 'Loading specs & PRDs', 'PRD comes from the canonical draft path', 'complete');

    // ── Step 4: Configure agent ─────────────────────────────────────────
    progress(4, 'Configuring agent', planningModel);

    // PAN-3960: one backend answer for the launcher and the launch.
    const launchBackend = await resolveLaunchBackend();

    let planningPrompt = await buildPlanningPrompt(issue, workspacePath, planningModel, resolvedEffort.effort, auto === true, probe === true, '', effectiveHarness);
    const memoryContext = await retrieveSpawnTimeMemoryContext({
      prompt: planningPrompt,
      issueId: issue.identifier,
      workspace: workspacePath,
      agentId: sessionName,
      role: 'plan',
      harness: effectiveHarness,
    });
    if (memoryContext) {
      planningPrompt = await buildPlanningPrompt(issue, workspacePath, planningModel, resolvedEffort.effort, auto === true, probe === true, memoryContext, effectiveHarness);
    }

    await writeFeatureContext(workspacePath, issue);

    // PAN-1048: emit 'claude --agent roles/plan.md --name <sessionName>'.
    // PAN-636: thread harness through so a planning kickoff with --harness pi
    // produces a `pi --mode rpc --model <id>` line and skips the --agent flag
    // (Pi has no agent-definition system).
    const cmdWithArgs = await getAgentRuntimeBaseCommand(planningModel, sessionName, roleAgentDefinitionPath('plan'), effectiveHarness, resolvedEffort.effort);
    const behavior = getHarnessBehavior(effectiveHarness);
    const piLauncherFields = behavior.usesRpcFifo
      ? await getOhmypiLauncherFields(sessionName, planningModel, resolvedEffort.effort, effectiveHarness)
      : {};
    const codexLauncherFields = behavior.usesCodexHome
      ? await getCodexLauncherFields(sessionName, planningModel, workspacePath, 'plan', resolvedEffort.effort, await prepareCodexOverdeckMcp({ agentId: sessionName, agentKind: 'agent', role: 'plan', harness: effectiveHarness, cwd: workspacePath, issueId: issue.identifier }))
      : {};
    const acpLauncherFields = behavior.launchCommandKind === 'acp-host'
      ? await getAcpLauncherFields(
          sessionName,
          planningModel,
          workspacePath,
          harnessLaunch.binaryPath,
          'plan',
          resolvedEffort.effort, effectiveHarness,
        )
      : {};
    // PAN-1837 review fix: planning explicitly threads harness but omitted
    // kimiCodeModel — buildKimiCodeCommand() throws 'kimi-code launcher
    // requires kimiCodeModel' before a session could be created.
    const kimiCodeLauncherFields = behavior.launchCommandKind === 'kimi-code-tui'
      ? getKimiCodeLauncherFields(planningModel, resolvedEffort.effort)
      : {};

    // Prime Agent (PAN-3668 WI-13): the host owns provider selection; its credential
    // travels in the pane env, never in provider exports or the launcher script.
    const primeLaunch = behavior.launchCommandKind === 'prime-agent-host'
      ? await getPrimeAgentLauncherFields(sessionName, planningModel, workspacePath, harnessLaunch.binaryPath, { authMode: await getProviderAuthMode(planningModel), effort: resolvedEffort.effort })
      : null;

    const providerExports = behavior.launchCommandKind === 'acp-host' || primeLaunch
      ? undefined
      : await getProviderExportsForModel(planningModel, effectiveHarness);

    // ── Write launcher script ──────────────────────────────────────────────
    // PAN-3917: the planning prompt is a file next to the launcher, not a
    // sessionHistory entry on a record. The agent is pointed straight at it.
    const planningPromptFile = join(agentStateDir, 'planning-prompt.md');
    await writeFile(planningPromptFile, planningPrompt);
    // PAN-5696: no tracker text (such as the title) in the message typed into the pane.
    const initMessage = `Please read ${planningPromptFile} and begin the planning session for ${issue.identifier}.`;
    const promptFile = join(agentStateDir, 'init-prompt.txt');
    const launcherScript = join(agentStateDir, 'launcher.sh');
    await writeFile(promptFile, initMessage);
    await writeLauncherScriptAtomic(
      launcherScript,
      generateLauncherScript({
        role: 'plan',
        harness: effectiveHarness,
        workingDir: workspacePath, workspaceEnv: await launchWorkspaceEnv(workspacePath),
        setTerminalEnv: true,
        overdeckEnv: { agentId: sessionName, issueId: issue.identifier, sessionType: 'plan' },
        gitGuardMode: 'default',
        providerExports,
        extraEnvExports: [harnessLaunch.pathExport],
        promptFile: (hostTransportFor(effectiveHarness) !== null || behavior.launchCommandKind === 'kimi-code-tui' || effectiveHarness === 'muse') ? undefined : promptFile,
        baseCommand: cmdWithArgs,
        appendSystemPromptFiles: await claudePlanningSystemPromptFiles(workspacePath, effectiveHarness),
        trapHup: true,
        debugLog: '/tmp/pan-launcher-debug.log',
        // tmux only: the sleep loop keeps the session around for inspection.
        // A Herdr pane outlives its process on its own, and a sleep loop in it
        // would be a non-shell foreground process — the Herdr liveness probe
        // would read a finished planner as alive forever.
        keepAlive: launchBackend.name === 'tmux',
        ...piLauncherFields,
        ...codexLauncherFields,
        ...acpLauncherFields,
        ...kimiCodeLauncherFields,
        ...(primeLaunch?.fields ?? {}),
        ...(await prepareAgentLaunchAccess({ agentId: sessionName, agentKind: 'agent', role: 'plan', harness: effectiveHarness, cwd: workspacePath, issueId: issue.identifier })), // PAN-5754
        ...(effectiveHarness === 'muse' ? { museModel: planningModel, museEffort: resolvedEffort.effort, museContextFile: await materializeMuseContext(sessionName, workspacePath, roleAgentDefinitionPath('plan')) } : {}),
      }),
    ); // PAN-5720: a fresh 0700 temp file renamed into place; never new content under an old mode.

    progress(4, 'Configuring agent', `${planningModel} — prompt & launcher ready`, 'complete');

    // ── Step 5: Launch planning session ───────────────────────────────────
    progress(5, 'Launching planning session', sessionName);

    console.log(`[claude-invoke] purpose=planning-agent | model=${planningModel} | source=spawn-planning-session.ts | session=${sessionName} | command="bash '${launcherScript}'"`);

    // PAN-3905: launchAgentPane pre-trusts the workspace in Claude Code, so an
    // existing workspace createWorkspace skipped is trusted too.
    await prepareTmuxServer(launchBackend, PLANNING_TMUX_GLOBAL_ENV_TO_UNSET);
    // PAN-3960: the planner goes through the same launch path as every other
    // agent — the issue workspace on the host's backend, stamped role=plan.
    // PAN-7877: a planner that ran before leaves a ready.json. A message must wait for this launch.
    clearReadySignal(sessionName);
    const launched: { pane: AgentPaneRef | null } = { pane: null };
    const launchPlanningSession = async (): Promise<void> => {
      launched.pane = await launchAgentPane({
        issueId: issue.identifier,
        cwd: workspacePath,
        agentId: sessionName,
        argv: ['bash', launcherScript],
        env: {
          ...buildPlanningSessionEnv(startedBy),
          ...(primeLaunch?.paneEnv ?? {}),
          OVERDECK_AGENT_ID: sessionName,
          OVERDECK_ISSUE_ID: issue.identifier,
          OVERDECK_SESSION_TYPE: 'plan',
        },
        tokens: {
          issue: issue.identifier,
          role: 'plan',
          harness: effectiveHarness,
          model: planningModel,
        },
      }, launchBackend);
    };
    if (behavior.launchCommandKind === 'kimi-code-tui') {
      try {
        await launchAndCaptureManagedKimiSession({
          agentId: sessionName,
          workspace: workspacePath,
          launch: launchPlanningSession,
        });
      } catch (error) {
        await closeAgentPane(sessionName);
        throw error;
      }
    } else {
      await launchPlanningSession();
    }
    // Protect a tmux session from being destroyed when clients disconnect.
    // When the dashboard's WebSocket terminal attaches and then detaches,
    // tmux can destroy the session if destroy-unattached is on. No-op on Herdr.
    await keepTmuxSessionOpen(launched.pane);

    // NOTE: No pre-resize of tmux window here. The WebSocket terminal handler
    // defers PTY spawn until the client sends its actual dimensions, so the
    // tmux window will be sized correctly from the start. Pre-resizing to
    // 200×50 caused a dimension cascade (200→120→actual) that garbled output.
    // See PAN-417 for the full forensic timeline.

    // Keep the launch non-healthy until every protocol-owned kickoff has completed.
    // PAN-1048 R2: legacy `runtime` field removed; AgentState carries `harness`.
    {
      const baseState = getAgentState(sessionName);
      saveAgentStateSync({
        ...(baseState ?? { id: sessionName, issueId: issue.identifier, workspace: workspacePath, startedAt: new Date().toISOString() }),
        model: planningModel,
        status: 'starting',
        role: 'plan',
        harness: effectiveHarness,
        auto: auto === true,
        startedBy,
        ...(launched.pane ? { backend: launched.pane.backend, paneId: launched.pane.paneId } : {}),
      });
    }

    if (behavior.usesCodexHome || hostTransportFor(effectiveHarness) !== null || behavior.launchCommandKind === 'kimi-code-tui' || effectiveHarness === 'muse') {
      const delivery = await deliverInitialPromptWithRetry(
        sessionName,
        initMessage,
        'spawnPlanningSession:initial-prompt',
      );
      if (!delivery.ok) {
        const errorMsg = `${behavior.displayName} planning kickoff prompt delivery failed: ${delivery.failure ?? 'unknown error'}`;
        console.error(`[start-planning] ${errorMsg}`);
        await closeAgentPane(sessionName);
        const existingErrState = getAgentState(sessionName);
        if (existingErrState) saveAgentStateSync({ ...existingErrState, status: 'error' });
        progress(5, 'Launching planning session', errorMsg, 'error');
        return { success: false, error: errorMsg };
      }
    }

    const runningState = getAgentState(sessionName);
    if (runningState) saveAgentStateSync({ ...runningState, status: 'running' });
    progress(5, 'Launching planning session', 'Agent running', 'complete');

    console.log(`[start-planning] Started local planning agent ${sessionName}`);
    return { success: true };

  } catch (err: any) {
    console.error(`[start-planning] Agent spawn failed for ${issue.identifier}:`, err);
    try {
      const existingCatchState = getAgentState(sessionName);
      if (existingCatchState) saveAgentStateSync({ ...existingCatchState, status: 'error' });
    } catch { /* ignore state write errors */ }
    return { success: false, error: err.message };
  }
}
