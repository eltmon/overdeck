import { renameSync, writeFileSync } from 'node:fs';

import { runAcceptanceAfterVerification } from './factory-verification.js';
import { markVerificationWorkerReviewable } from './verification-worker-supervisor.js';
import {
  runVerificationForIssueInProcess,
  type VerificationRunnerOptions,
  type WorkspaceInfo,
} from './verification-runner.js';

type WorkerRequest = {
  issueId: string;
  workspacePath: string;
  workspaceInfo: WorkspaceInfo;
  logPrefix: string;
  options: Pick<VerificationRunnerOptions, 'syncTargetBranch' | 'skipPlanChecklist'>;
  runId: string;
  resultPath: string;
};

function writeResult(path: string, value: unknown): void {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value)}\n`);
  renameSync(temp, path);
}

const raw = process.argv[2];
if (!raw) throw new Error('Verification worker request is required');
const request = JSON.parse(raw) as WorkerRequest;

try {
  const result = await runVerificationForIssueInProcess(
    request.issueId,
    request.workspacePath,
    request.workspaceInfo,
    request.logPrefix,
    { ...request.options, onQuickChecksPassed: () => markVerificationWorkerReviewable(request.issueId, request.runId) },
  );
  writeResult(request.resultPath, result);
  // PAN-6513: after the result exists, so review is not delayed; observe-only, never rejects.
  await runAcceptanceAfterVerification(result, request);
} catch (error) {
  writeResult(request.resultPath, {
    outcome: 'error',
    message: error instanceof Error ? error.message : String(error),
  });
  process.exitCode = 1;
}
