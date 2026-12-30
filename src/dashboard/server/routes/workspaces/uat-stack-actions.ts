import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { emitActivityEntry } from '../../../../lib/activity-logger.js';
import { removalRefusedText, whyRemovalIsRefused } from '../../../../lib/lifecycle/teardown-gate.js';
import { teardownWorkspace } from '../../../../lib/lifecycle/teardown-workspace.js';
import { requireIssueProjectPath } from '../../../../lib/issue-home.js';
import { parseIssueId } from '../../../../lib/issue-id.js';
import { getProjectSync, resolveProjectFromIssueSync } from '../../../../lib/projects.js';
import { DEVCONTAINER_DIRNAME } from '../../../../lib/workspace/devcontainer-renderer.js';
import { composeProjectNameForWorkspace } from '../../../../lib/workspace/rebuild-stack.js';
import { workspaceStackActionArgs } from '../../../../lib/workspace-manager/docker.js';
import { dockerCommand } from '../../docker-command.js';
import { jsonResponse } from '../../http-helpers.js';
import { rejectUnauthorizedDashboardRequest, rejectUnsafeDashboardMutationRequest } from '../dashboard-auth.js';
import { httpHandler } from '../http-handler.js';
import { requestWorkspaceWake } from '../workspace-wake.js';
import {
  appendActivityOutput,
  completePendingOperation,
  logActivity,
  setPendingOperation,
  updateActivity,
} from '../workspaces.js';

const execFileAsync = promisify(execFile);

type UatStackPendingOperation = 'start-stack' | 'stop-stack' | 'restart-stack' | 'reap-workspace';

const WORKSPACE_COMPOSE_FILES = [
  'docker-compose.devcontainer.yml',
  'docker-compose.yml',
  'docker-compose.yaml',
  'compose.yml',
  'compose.yaml',
];

interface WorkspaceStackContext {
  issueId: string;
  projectPath: string;
  workspacePath: string;
  /** Null when the workspace's devcontainer files were cleaned away — stack
   * lifecycle commands then run by compose project name (container labels). */
  composeFile: string | null;
  composeProjectName: string;
  projectName?: string;
}

function findWorkspaceComposeFile(workspacePath: string): string | null {
  const devcontainerDir = join(workspacePath, DEVCONTAINER_DIRNAME);
  for (const file of WORKSPACE_COMPOSE_FILES) {
    const fullPath = join(devcontainerDir, file);
    if (existsSync(fullPath)) return fullPath;
  }
  return null;
}

/**
 * Discover the compose project name from existing container labels. The
 * declared-name sources (compose file, dev script) can be gone — teardown or
 * cleanup removes the workspace .devcontainer dir while the stack's containers
 * survive — and the label on those containers is then the only truth.
 */
async function discoverComposeProjectName(issueId: string): Promise<string | null> {
  const suffix = `feature-${issueId.toLowerCase()}`;
  try {
    const { stdout } = await execFileAsync('docker', [
      'ps',
      '-a',
      '--format',
      '{{.Label "com.docker.compose.project"}}',
    ], { encoding: 'utf-8', timeout: 10_000 });
    const projects = [...new Set(stdout.split('\n').map(line => line.trim()).filter(Boolean))];
    return projects.find(name => name.endsWith(suffix)) ?? null;
  } catch {
    return null;
  }
}

function resolveWorkspaceStackContext(issueId: string): WorkspaceStackContext | { error: string; status: number } {
  const parsed = parseIssueId(issueId);
  if (!parsed) return { error: 'Invalid issue ID', status: 400 };

  const normalizedIssueId = parsed.raw.toUpperCase();
  const issueLower = normalizedIssueId.toLowerCase();
  const resolvedProject = resolveProjectFromIssueSync(normalizedIssueId);
  const projectConfig = resolvedProject ? getProjectSync(resolvedProject.projectKey) : null;
  const projectPath = resolvedProject?.projectPath ?? requireIssueProjectPath(normalizedIssueId);
  const workspacePath = join(
    projectPath,
    projectConfig?.workspace?.workspaces_dir ?? 'workspaces',
    `feature-${issueLower}`,
  );

  if (!existsSync(workspacePath)) {
    return { error: `Workspace not found for ${normalizedIssueId}`, status: 404 };
  }

  const composeFile = findWorkspaceComposeFile(workspacePath);

  try {
    return {
      issueId: normalizedIssueId,
      projectPath,
      workspacePath,
      composeFile,
      composeProjectName: composeProjectNameForWorkspace(workspacePath, normalizedIssueId),
      projectName: projectConfig?.name,
    };
  } catch (err: unknown) {
    return {
      error: err instanceof Error ? err.message : String(err),
      status: 409,
    };
  }
}

function spawnCommandActivity(
  command: string,
  args: string[],
  description: string,
  cwd: string,
  options: { issueId: string; pendingOperation: UatStackPendingOperation },
): string {
  const activityId = Date.now().toString();
  setPendingOperation(options.issueId, options.pendingOperation);
  emitActivityEntry({
    source: 'dashboard',
    level: 'info',
    audience: 'timeline',
    issueId: options.issueId.toUpperCase(),
    message: `${description} started`,
  });
  logActivity({
    id: activityId,
    timestamp: new Date().toISOString(),
    command: [command, ...args].join(' '),
    status: 'running',
    output: [],
  });

  const child = spawn(command, args, {
    cwd,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (data) => {
    data.toString().split('\n').filter(Boolean).forEach((line: string) => {
      appendActivityOutput(activityId, line);
    });
  });
  child.stderr?.on('data', (data) => {
    data.toString().split('\n').filter(Boolean).forEach((line: string) => {
      appendActivityOutput(activityId, `[stderr] ${line}`);
    });
  });
  child.on('close', (code) => {
    const ok = code === 0;
    updateActivity(activityId, { status: ok ? 'completed' : 'failed' });
    completePendingOperation(options.issueId, ok ? null : `${command} exited ${code ?? 'unknown'}`);
    emitActivityEntry({
      source: 'dashboard',
      level: ok ? 'success' : 'error',
      audience: ok ? 'timeline' : 'feed',
      issueId: options.issueId.toUpperCase(),
      message: `${description} ${ok ? 'completed' : 'failed'}`,
    });
  });

  return activityId;
}

function spawnEffectActivity(
  description: string,
  issueId: string,
  pendingOperation: UatStackPendingOperation,
  run: (activityId: string) => Promise<void>,
): string {
  const activityId = Date.now().toString();
  setPendingOperation(issueId, pendingOperation);
  emitActivityEntry({
    source: 'dashboard',
    level: 'info',
    audience: 'timeline',
    issueId: issueId.toUpperCase(),
    message: `${description} started`,
  });
  logActivity({
    id: activityId,
    timestamp: new Date().toISOString(),
    command: description,
    status: 'running',
    output: [],
  });

  void run(activityId)
    .then(() => {
      updateActivity(activityId, { status: 'completed' });
      completePendingOperation(issueId, null);
      emitActivityEntry({
        source: 'dashboard',
        level: 'success',
        audience: 'timeline',
        issueId: issueId.toUpperCase(),
        message: `${description} completed`,
      });
    })
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      appendActivityOutput(activityId, message);
      updateActivity(activityId, { status: 'failed' });
      completePendingOperation(issueId, message);
      emitActivityEntry({
        source: 'dashboard',
        level: 'error',
        audience: 'feed',
        issueId: issueId.toUpperCase(),
        message: `${description} failed`,
      });
    });

  return activityId;
}

const postWorkspaceStackActionRoute = HttpRouter.add(
  'POST',
  '/api/workspaces/:issueId/stack/:action',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;

    const params = yield* HttpRouter.params;
    const issueId = params['issueId'] ?? '';
    const action = params['action'] ?? '';
    if (action !== 'start' && action !== 'stop' && action !== 'restart') {
      return jsonResponse({ error: 'Invalid stack action' }, { status: 400 });
    }

    const context = resolveWorkspaceStackContext(issueId);
    if ('error' in context) {
      return jsonResponse({ error: context.error }, { status: context.status });
    }

    const description = `${action[0].toUpperCase()}${action.slice(1)} stack for ${context.issueId}`;

    // `compose start` never creates a container, and an unconditional `up`
    // would re-run `init` outside the stack lock — go through the wake
    // coordinator for ui-profile containers, the same way every other
    // starter does (PAN-6449). But the wake coordinator only starts
    // *wakeable* services (frontend/server/fe/dev/api, plus any configured
    // idle-stop service) — a project with a non-wakeable service (a
    // database, a second backend) would otherwise stay down after a Stop
    // (NFR-3, review fix). `compose start` never creates a container, so it
    // is always safe to run first and restart whatever Stop stopped.
    if (action === 'start') {
      const activityId = spawnEffectActivity(description, context.issueId, 'start-stack', async () => {
        try {
          if (context.composeFile) {
            await execFileAsync(
              'docker',
              workspaceStackActionArgs('start', context.composeFile, context.composeProjectName),
              { cwd: dirname(context.composeFile), encoding: 'utf-8', timeout: 60_000 },
            );
          } else {
            const discovered = await discoverComposeProjectName(context.issueId);
            if (discovered) {
              await execFileAsync('docker', ['compose', '-p', discovered, 'start'], {
                cwd: context.workspacePath,
                encoding: 'utf-8',
                timeout: 60_000,
              });
            }
          }
        } catch (err: unknown) {
          console.warn(`[uat-stack-actions] start: restarting ${context.issueId}'s existing containers failed: ${err instanceof Error ? err.message : String(err)}`);
        }

        const status = await requestWorkspaceWake(context.issueId, 'dashboard', { fresh: true });
        if (status.state === 'failed' || status.state === 'no-stack') throw new Error(status.message);
      });
      return jsonResponse({
        success: true,
        message: `${description} started`,
        activityId,
      });
    }

    const pendingOperation = action === 'stop' ? 'stop-stack' : 'restart-stack';

    // Compose file gone (devcontainer dir cleaned) → operate on the existing
    // containers by their compose-project label instead.
    let composeArgs: string[];
    let cwd: string;
    if (context.composeFile) {
      composeArgs = workspaceStackActionArgs(action, context.composeFile, context.composeProjectName);
      cwd = dirname(context.composeFile);
    } else {
      const discovered = yield* Effect.promise(() => discoverComposeProjectName(context.issueId));
      if (!discovered) {
        return jsonResponse({
          error: `No compose file or stack containers found for ${context.issueId} — use Rebuild to recreate the stack`,
        }, { status: 404 });
      }
      composeArgs = ['compose', '-p', discovered, action];
      cwd = context.workspacePath;
    }
    const activityId = spawnCommandActivity(
      'docker',
      composeArgs,
      description,
      cwd,
      { issueId: context.issueId, pendingOperation },
    );

    return jsonResponse({
      success: true,
      message: `${description} started`,
      activityId,
    });
  })),
);

const getWorkspaceStackLogsRoute = HttpRouter.add(
  'GET',
  '/api/workspaces/:issueId/stack-logs',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnauthorizedDashboardRequest(request);
    if (authError) return authError;

    const params = yield* HttpRouter.params;
    const issueId = params['issueId'] ?? '';
    const context = resolveWorkspaceStackContext(issueId);
    if ('error' in context) {
      return jsonResponse({ error: context.error }, { status: context.status });
    }

    const stackName = context.composeFile
      ? context.composeProjectName
      : (yield* Effect.promise(() => discoverComposeProjectName(context.issueId))) ?? context.composeProjectName;
    const { stdout } = yield* Effect.promise(() => execFileAsync('docker', [
      'ps',
      '-a',
      '--filter',
      `label=com.docker.compose.project=${stackName}`,
      '--format',
      '{{.Names}}',
    ], { encoding: 'utf-8', timeout: 10_000 }));
    const names = stdout.split('\n').map(line => line.trim()).filter(Boolean);
    const chunks: string[] = [];
    for (const name of names) {
      const chunk = yield* dockerCommand(() => execFileAsync('docker', [
        'logs',
        '--tail',
        '200',
        '--timestamps',
        name,
      ], { encoding: 'utf-8', timeout: 10_000, maxBuffer: 2 * 1024 * 1024 })).pipe(
        Effect.match({
          onSuccess: ({ stdout: logs, stderr }) => `--- ${name} ---\n${logs}${stderr ? `\n${stderr}` : ''}`.trimEnd(),
          onFailure: ({ cause }) => `--- ${name} ---\n${cause instanceof Error ? cause.message : String(cause)}`,
        }),
      );
      chunks.push(chunk);
    }

    return jsonResponse({
      success: true,
      issueId: context.issueId,
      stackName,
      logs: chunks.join('\n\n'),
    });
  })),
);

const getWorkspaceStateDirRoute = HttpRouter.add(
  'GET',
  '/api/workspaces/:issueId/state-dir',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnauthorizedDashboardRequest(request);
    if (authError) return authError;

    const params = yield* HttpRouter.params;
    const issueId = params['issueId'] ?? '';
    const context = resolveWorkspaceStackContext(issueId);
    if ('error' in context) {
      return jsonResponse({ error: context.error }, { status: context.status });
    }
    return jsonResponse({
      success: true,
      issueId: context.issueId,
      path: context.workspacePath,
      stackName: context.composeProjectName,
    });
  })),
);

const postWorkspaceReapRoute = HttpRouter.add(
  'POST',
  '/api/workspaces/:issueId/reap',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;

    const params = yield* HttpRouter.params;
    const issueId = params['issueId'] ?? '';
    const context = resolveWorkspaceStackContext(issueId);
    if ('error' in context) {
      return jsonResponse({ error: context.error }, { status: context.status });
    }

    const lifecycle = {
      issueId: context.issueId,
      projectPath: context.projectPath,
      projectName: context.projectName,
    };

    // PAN-8085: the teardown ends the agents first, so unsaved work is looked
    // for here, before anything ends.
    const refused = yield* Effect.promise(() => whyRemovalIsRefused(lifecycle));
    if (refused) {
      return jsonResponse({ error: removalRefusedText(context.issueId, refused) }, { status: 409 });
    }

    const activityId = spawnEffectActivity(
      `Reap workspace for ${context.issueId}`,
      context.issueId,
      'reap-workspace',
      async (id) => {
        const steps = await Effect.runPromise(teardownWorkspace(lifecycle, {
          deleteBranches: false,
        }));
        for (const step of steps) {
          const detail = step.details?.length ? `: ${step.details.join('; ')}` : '';
          appendActivityOutput(id, `${step.success ? '✓' : step.skipped ? '-' : '✗'} ${step.step}${detail}${step.error ? ` (${step.error})` : ''}`);
        }
        const failed = steps.find(step => !step.success && !step.skipped);
        if (failed) {
          throw new Error(failed.error ?? `${failed.step} failed`);
        }
        // The second look: an agent wrote something while it ended. The step
        // is skipped, but the removal the person asked for did not happen.
        const kept = steps.find(step => step.step === 'teardown:work-kept');
        if (kept) {
          throw new Error(kept.details?.join('; ') ?? 'The workspace was kept');
        }
      },
    );

    return jsonResponse({
      success: true,
      message: `Reaping workspace for ${context.issueId}`,
      activityId,
    });
  })),
);

export const uatStackActionRouteLayer = Layer.mergeAll(
  postWorkspaceStackActionRoute,
  getWorkspaceStackLogsRoute,
  getWorkspaceStateDirRoute,
  postWorkspaceReapRoute,
);
