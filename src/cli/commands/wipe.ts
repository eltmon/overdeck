import chalk from 'chalk';
import { Effect } from 'effect';
import { homedir } from 'os';
import { join } from 'path';
import { readFileSync, existsSync } from 'fs';
import { extractPrefix } from '../../lib/issue-id.js';
import { getIssuePrefix } from '../../lib/projects.js';
import { appendOperatorInterventionEvent } from '../../lib/operator-interventions.js';

interface WipeOptions {
  workspace?: boolean;
  yes?: boolean;
  force?: boolean;
}

export async function wipeCommand(issueId: string, options: WipeOptions): Promise<void> {
  console.log(chalk.yellow(`\n🔥 Reset issue to Todo for ${issueId}\n`));
  console.log(chalk.yellow('This touches workspace files, running processes, git branches, review state, xBRIEF task state, and tracker status.'));

  if (!options.yes && !options.force) {
    const readline = await import('readline');
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });

    const confirmed = await new Promise<boolean>((resolve) => {
      rl.question(chalk.red(`This will destroy the workspace and reset ${issueId} to Todo. Continue? [y/N] `), (answer) => {
        rl.close();
        resolve(answer.toLowerCase() === 'y' || answer.toLowerCase() === 'yes');
      });
    });

    if (!confirmed) {
      console.log(chalk.gray('Aborted.'));
      return;
    }
  }

  const prefix = extractPrefix(issueId);
  if (!prefix) {
    console.log(chalk.red('  ✗ Could not extract prefix from issue ID'));
    return;
  }

  const projectsYamlPath = join(homedir(), '.overdeck', 'projects.yaml');
  let projectPath: string | undefined;
  if (existsSync(projectsYamlPath)) {
    try {
      const yaml = await import('js-yaml');
      const projectsConfig = yaml.load(readFileSync(projectsYamlPath, 'utf-8')) as any;
      const configs = Object.values(projectsConfig.projects || {}) as any[];
      projectPath = (configs.find((config) => getIssuePrefix(config)?.toUpperCase() === prefix)
        ?? configs.find((config) => config.issue_prefixes?.some((entry: string) => entry.toUpperCase() === prefix)))?.path;
    } catch {
      // Ignore YAML parse errors
    }
  }

  if (!projectPath) {
    console.log(chalk.red('  ✗ Could not resolve project path'));
    return;
  }

  const issueLower = issueId.toLowerCase();
  const workspacePath = join(projectPath, 'workspaces', `feature-${issueLower}`);
  const workspaceConfigPath = join(workspacePath, '.overdeck', 'workspace.json');

  let projectName = '';
  let githubMeta: { owner: string; repo: string; number: number } | undefined;
  if (existsSync(workspaceConfigPath)) {
    try {
      const workspaceConfig = JSON.parse(readFileSync(workspaceConfigPath, 'utf-8'));
      projectName = workspaceConfig.projectName || '';
      if (workspaceConfig.github?.owner && workspaceConfig.github?.repo && workspaceConfig.github?.number) {
        githubMeta = workspaceConfig.github;
      }
    } catch {
      // best effort
    }
  }

  const { resetToTodo } = await import('../../lib/lifecycle/index.js');
  const result = await Effect.runPromise(resetToTodo({
    issueId,
    projectPath,
    projectName,
    ...(githubMeta ? { github: githubMeta } : {}),
  }, {
    deleteWorkspace: options.workspace !== false,
    deleteBranches: options.workspace !== false,
    resetIssue: true,
  }));

  for (const step of result.steps) {
    if (step.details) {
      for (const detail of step.details) {
        console.log(step.success ? chalk.green(`  ✓ ${detail}`) : chalk.yellow(`  ⚠ ${detail}`));
      }
    }
    if (step.error) {
      console.log(chalk.yellow(`  ⚠ ${step.error}`));
    }
  }

  if (result.success) {
    await appendOperatorInterventionEvent({ issueId, kind: 'deep_wipe', source: 'pan wipe' });
    console.log(chalk.green(`\n✓ Reset completed for ${issueId}`));
  } else {
    console.log(chalk.yellow(`\n⚠ Reset completed with errors for ${issueId}`));
  }
}
