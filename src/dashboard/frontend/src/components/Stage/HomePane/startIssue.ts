/**
 * PAN-5294 G-D9, PAN-8025 — the one request that starts the work agent of an
 * issue. It returns a tagged result (guardrail acknowledgement, Codex re-auth,
 * start-block recovery, refusal) and says nothing to the person itself:
 * `lib/issueStart.ts` asks the questions and shows the messages.
 */
import type { StartAgentResponse } from '../../../types'
import { isCodexBlockedResponse, setPendingCodexSpawn } from '../../../lib/pending-codex-spawn'
import { openRecoveryForStartBlock } from '../../../lib/resumeRecovery'
import { toastStartWarnings } from '../../../lib/start-warnings'
import { dashboardMutationJsonHeaders } from '../../../lib/wsTransport'
import type { Harness } from '@overdeck/contracts'

export type StartIssueResult =
  /** `startingContainers`: the agent begins when the containers of its workspace are ready. */
  | { kind: 'started'; startingContainers?: true }
  | { kind: 'needs-ack'; warnings: string[] }
  | { kind: 'codex-blocked'; message: string; hint?: string }
  | { kind: 'recovery' }
  /** A start of this issue already runs. */
  | { kind: 'running'; message: string }
  | { kind: 'error'; message: string; hint?: string; noAnswer?: true }

export async function startIssueAgent(
  issueId: string,
  { acknowledged, model, harness }: { acknowledged: boolean; model?: string; harness?: Harness },
): Promise<StartIssueResult> {
  const body: Record<string, unknown> = {
    issueId,
    ...(model ? { model } : {}),
    ...(harness ? { harness } : {}),
    ...(acknowledged ? { guardrailAcknowledged: true } : {}),
  }
  let res: Response
  try {
    res = await fetch('/api/agents', {
      method: 'POST',
      credentials: 'include',
      headers: await dashboardMutationJsonHeaders(),
      body: JSON.stringify(body),
    })
  } catch (err) {
    // `fetch` rejects with a TypeError when nothing answered.
    return { kind: 'error', message: err instanceof Error ? err.message : String(err), ...(err instanceof TypeError ? { noAnswer: true as const } : {}) }
  }
  const data = await res.json().catch(() => ({})) as StartAgentResponse

  if (res.status === 409 && data.requiresAcknowledgement && !acknowledged) {
    return { kind: 'needs-ack', warnings: (data.guardrails?.warnings ?? []).map((warning) => warning.message) }
  }
  if (res.ok) {
    toastStartWarnings(data, { issueId })
    return { kind: 'started', ...(data.startingContainers ? { startingContainers: true as const } : {}) }
  }
  if (isCodexBlockedResponse(res, data)) {
    setPendingCodexSpawn(body)
    return { kind: 'codex-blocked', message: data.error || 'Codex authentication expired — re-authenticate to continue', hint: data.hint }
  }
  // Start-block 409s open the recovery dialog; the dialog closes and it takes over.
  if (openRecoveryForStartBlock(res.status, data, issueId, { url: '/api/agents', body })) return { kind: 'recovery' }
  if (res.status === 409 && data.code === 'AGENT_START_IN_FLIGHT') return { kind: 'running', message: data.error ?? `${issueId} is already starting` }
  return { kind: 'error', message: data.error || `Request failed (${res.status})`, hint: data.hint }
}
