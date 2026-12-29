/**
 * `pan acceptance` handlers (PAN-6513), registered in acceptance.ts.
 *
 * `run` evaluates the scenario-referencing criteria at the workspace HEAD,
 * exactly as the verification worker does after a passed run; `list` prints
 * the stored receipts; `replay` re-runs one stored evaluation with its stored
 * synthetic fixtures; `follow-up` shows who owns a failed result and what would
 * be sent to them, `--send` sends it, and
 * `answer` stores the owner's reply (PAN-7865). The library modules are imported when a handler runs.
 */

import { access, readFile } from 'node:fs/promises';

import type { FollowUpTarget } from '../../lib/cloister/acceptance-follow-up.js';
import type { StoredFollowUp } from '../../lib/cloister/acceptance-follow-up-store.js';

function fail(message: string): void {
  console.error(message);
  process.exitCode = 1;
}

async function resolveProjectKey(issueId: string): Promise<string | null> {
  const { resolveProjectFromIssueSync } = await import('../../lib/projects.js');
  return resolveProjectFromIssueSync(issueId)?.projectKey ?? null;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

const DISABLED_HINT = 'Acceptance checks are off for this project. Set verification.acceptance.enabled: true in projects.yaml.';

export async function acceptanceRunCommand(id: string): Promise<void> {
  const issueId = id.toUpperCase();
  // The opt-in comes first, so a disabled project gets the hint whether or not it has a workspace.
  const projectKey = await resolveProjectKey(issueId);
  const { getProjectSync } = await import('../../lib/projects.js');
  const { resolveAcceptanceConfig, runAcceptanceEvaluations } = await import('../../lib/cloister/factory-verification.js');
  if (!projectKey || !resolveAcceptanceConfig(getProjectSync(projectKey)).enabled) {
    fail(DISABLED_HINT);
    return;
  }
  const { workspacePathForIssue } = await import('../../lib/workspace/stack-idle-config.js');
  const workspacePath = workspacePathForIssue(issueId);
  if (!workspacePath || !(await exists(workspacePath))) {
    fail(`No workspace for ${issueId}`);
    return;
  }
  // The per-result lines below are the CLI's output; silence the library's progress log.
  const summary = await runAcceptanceEvaluations(
    { issueId, workspacePath, isRemote: false, logPrefix: 'acceptance-cli' },
    { log: () => undefined },
  );
  switch (summary.status) {
    case 'disabled':
      fail(DISABLED_HINT);
      return;
    case 'no-plan':
      console.log(`${issueId} has no plan, so there is nothing to evaluate.`);
      return;
    case 'no-scenarios':
      console.log(`No acceptance criterion of ${issueId} references a protected scenario, so there is nothing to evaluate.`);
      return;
    case 'remote-unsupported':
      fail(`Acceptance checks do not run in remote workspaces (${issueId}).`);
      return;
    case 'unsupported-layout':
      fail(`Acceptance checks support only a single-repo project whose plan home is that repo (${issueId}).`);
      return;
    case 'error':
      fail(`Acceptance checks failed: ${summary.message}`);
      return;
    case 'evaluated':
      for (const result of summary.results) {
        console.log(
          `${result.criterion.itemId}/${result.criterion.subItemId}  ${result.outcome}  ${result.reason ?? '-'}  ${result.evaluationId ?? '-'}`,
        );
      }
      return;
  }
}

export async function acceptanceListCommand(id: string, options: { json?: boolean } = {}): Promise<void> {
  const issueId = id.toUpperCase();
  const projectKey = await resolveProjectKey(issueId);
  if (!projectKey) {
    fail(`No project for ${issueId}`);
    return;
  }
  const { listReceipts } = await import('../../lib/cloister/factory-receipts.js');
  const receipts = await listReceipts(projectKey, issueId);
  if (options.json) {
    console.log(JSON.stringify(receipts, null, 2));
    return;
  }
  if (receipts.length === 0) {
    console.log(`No acceptance receipts for ${issueId}`);
    return;
  }
  for (const r of receipts) {
    console.log(
      [
        r.evaluationId,
        `${r.criterion.itemId}/${r.criterion.subItemId}`,
        r.outcome,
        r.reason ?? '-',
        r.commit.slice(0, 8),
        r.finishedAt,
        r.replayOf ? `replay of ${r.replayOf}` : '-',
      ].join('  '),
    );
  }
}

export async function acceptanceReplayCommand(id: string, evaluationId: string): Promise<void> {
  const issueId = id.toUpperCase();
  const projectKey = await resolveProjectKey(issueId);
  if (!projectKey) {
    fail(`No project for ${issueId}`);
    return;
  }
  const { getProjectSync } = await import('../../lib/projects.js');
  const { resolveAcceptanceConfig } = await import('../../lib/cloister/factory-verification.js');
  const { replayEvaluation } = await import('../../lib/cloister/factory-runner.js');
  const { timeoutMs } = resolveAcceptanceConfig(getProjectSync(projectKey));
  const result = await replayEvaluation({ projectKey, issueId, evaluationId, timeoutMs });
  if (result.status === 'refused') {
    fail(`Replay refused: ${result.reason} — ${result.detail}`);
    return;
  }
  const receipt = result.receipt;
  console.log(`Evaluation ${receipt.evaluationId} (replay of ${evaluationId})`);
  console.log(`Outcome: ${receipt.outcome}${receipt.reason ? ` (${receipt.reason})` : ''}`);
  console.log(`Evidence: ${receipt.evidence.uri}`);
}

/**
 * Who this process speaks for. It never goes through the dashboard: there an
 * unisolated agent carries the internal token and looks like the operator (D-10).
 */
async function followUpSender() {
  const { isOperatorSender, senderFromEnv, tokensFromLaunchMetadata } = await import('../../lib/terminal-backends/prompt-guard.js');
  const { getAgentState } = await import('../../lib/agents/agent-state-read.js');
  const { isInsideHarness } = await import('../../lib/harness-process.js');
  const sender = senderFromEnv(process.env, (agentId) => tokensFromLaunchMetadata(getAgentState(agentId)));
  return { sender, operator: isOperatorSender(sender) && !isInsideHarness(process.env) };
}

function targetLine(target: FollowUpTarget): string {
  return `${target.id} (${target.state}). ${target.detail}`;
}

function deliveryWords({ outcome }: StoredFollowUp): string {
  if (!outcome) return 'delivery not known';
  const words = outcome.state === 'not-sent' ? 'not sent' : outcome.state;
  return outcome.reason ? `${words}: ${outcome.reason}` : words;
}

export async function acceptanceFollowUpCommand(
  id: string,
  evaluationId: string,
  options: { to?: string; send?: boolean; after?: string } = {},
): Promise<void> {
  const issueId = id.toUpperCase();
  if (options.send && options.to === undefined) {
    fail('Not sent: name the target with --to');
    return;
  }
  if (options.after !== undefined && !/^\d+$/.test(options.after)) {
    fail('Not sent: --after must be a follow-up number, or 0 for none');
    return;
  }
  const projectKey = await resolveProjectKey(issueId);
  if (!projectKey) {
    fail(`No project for ${issueId}`);
    return;
  }
  const { previewFollowUp, sendFollowUp } = await import('../../lib/cloister/acceptance-follow-up.js');
  const request = { projectKey, issueId, evaluationId, ...(await followUpSender()) };
  if (options.send && options.to !== undefined) {
    const result = await sendFollowUp({ ...request, target: options.to, after: Number(options.after ?? 0) });
    if (result.status === 'refused') {
      fail(`Not sent (${result.reason}): ${result.detail}`);
      return;
    }
    const { followUp } = result;
    if (result.status === 'existing') {
      console.log(`Follow-up ${followUp.record.number} already exists (${deliveryWords(followUp)}). Nothing new was sent.`);
      return;
    }
    console.log(`Follow-up ${followUp.record.number} to ${followUp.record.target}: ${deliveryWords(followUp)}`);
    if (followUp.outcome?.state === 'not-sent') process.exitCode = 1;
    return;
  }

  const preview = await previewFollowUp({ ...request, ...(options.to === undefined ? {} : { target: options.to }) });
  const { target, refusal } = preview;
  if (target) {
    console.log(`To: ${targetLine(target)}`);
  } else if (preview.candidates.length > 0) {
    console.log('Possible owners (choose one with --to):');
    for (const candidate of preview.candidates) console.log(`  ${targetLine(candidate)}`);
  }
  for (const earlier of preview.series) {
    console.log(`Earlier: follow-up ${earlier.record.number} to ${earlier.record.target} (${deliveryWords(earlier)})`);
  }
  if (preview.message !== null) {
    console.log('');
    console.log(preview.message);
    console.log('');
  }
  if (!refusal && target) {
    console.log(`Nothing was sent. To send it: pan acceptance follow-up ${issueId} ${evaluationId} --to ${target.id} --send --after ${preview.series.at(-1)?.record.number ?? 0}`);
    return;
  }
  if (preview.alternatives.length > 0 && refusal?.reason !== 'repeat-stopped') {
    console.log(`Other agents of ${issueId} (choose one with --to):`);
    for (const other of preview.alternatives) console.log(`  ${targetLine(other)}`);
  }
  if (refusal) fail(`Not sent (${refusal.reason}): ${refusal.detail}`);
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks).toString('utf8');
}

export async function acceptanceAnswerCommand(
  id: string,
  number: string,
  options: { file?: string; stdin?: boolean; status?: string } = {},
): Promise<void> {
  const issueId = id.toUpperCase();
  if (!/^\d+$/.test(number)) {
    fail(`${number} is not a follow-up number.`);
    return;
  }
  if (Boolean(options.file) === Boolean(options.stdin)) {
    fail('Pass exactly one of --file <path> or --stdin.');
    return;
  }
  const { FOLLOW_UP_ANSWER_STATUSES } = await import('../../lib/cloister/acceptance-follow-up-store.js');
  const status = FOLLOW_UP_ANSWER_STATUSES.find((known) => known === (options.status ?? 'done'));
  if (!status) {
    fail(`--status must be done, blocked or failed; got ${options.status}.`);
    return;
  }
  let body: string;
  try {
    body = options.file ? await readFile(options.file, 'utf8') : await readStdin();
  } catch (error) {
    fail(`Cannot read the answer: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  const projectKey = await resolveProjectKey(issueId);
  if (!projectKey) {
    fail(`No project for ${issueId}`);
    return;
  }
  const { answerFollowUp } = await import('../../lib/cloister/acceptance-follow-up.js');
  // No OVERDECK_AGENT_ID means an operator shell, as for `pan worker report`.
  const from = process.env.OVERDECK_AGENT_ID?.trim() || null;
  const result = await answerFollowUp({ projectKey, issueId, number: Number(number), from, status, body });
  if (result.status === 'refused') {
    fail(`Not recorded (${result.reason}): ${result.detail}`);
    return;
  }
  console.log(`answer ${result.seq} to follow-up ${number} recorded`);
}
