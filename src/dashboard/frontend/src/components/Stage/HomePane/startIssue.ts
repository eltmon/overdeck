/**
 * PAN-5294 G-D9 — the Start request sequence behind Home's Start an issue
 * dialog, kept out of the view. It mirrors IssueComposer's spawn handling
 * (guardrail acknowledgement, Codex re-auth, start-block recovery) but returns
 * a tagged result so the dialog can show the guardrail warnings itself
 * instead of a window.confirm.
 */
import type { Issue, StartAgentResponse } from '../../../types'
import { isCodexBlockedResponse, setPendingCodexSpawn } from '../../../lib/pending-codex-spawn'
import { openRecoveryForStartBlock } from '../../../lib/resumeRecovery'
import { toastStartWarnings } from '../../../lib/start-warnings'
import { useDashboardStore } from '../../../lib/store'
import { dashboardMutationJsonHeaders } from '../../../lib/wsTransport'
import { useDeckDialogs } from '../../frame/deck/useIssueSessionActions'

export type StartIssueResult =
  | { kind: 'started' }
  | { kind: 'needs-ack'; warnings: string[] }
  | { kind: 'codex-blocked'; message: string }
  | { kind: 'recovery' }
  /** A start of this issue already runs. */
  | { kind: 'running'; message: string }
  | { kind: 'error'; message: string; noAnswer?: true }

export async function startIssueAgent(
  issueId: string,
  { acknowledged }: { acknowledged: boolean },
): Promise<StartIssueResult> {
  const body: Record<string, unknown> = acknowledged ? { issueId, guardrailAcknowledged: true } : { issueId }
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
    return { kind: 'started' }
  }
  if (isCodexBlockedResponse(res, data)) {
    setPendingCodexSpawn(body)
    return { kind: 'codex-blocked', message: data.hint || data.error || 'Codex authentication expired — re-authenticate to continue' }
  }
  // Start-block 409s open the recovery dialog; the dialog closes and it takes over.
  if (openRecoveryForStartBlock(res.status, data, issueId)) return { kind: 'recovery' }
  if (res.status === 409 && data.code === 'AGENT_START_IN_FLIGHT') return { kind: 'running', message: data.error ?? `${issueId} is already starting` }
  return { kind: 'error', message: data.error || data.hint || `Failed to start ${issueId}` }
}

/** Open the deck PlanDialog for `issueId` exactly as useIssueSessionActions' handleOpenPlanDialog does. */
export function openIssuePlanDialog(issueId: string) {
  const issues = useDashboardStore.getState().issuesRaw as Issue[]
  const found = issues.find((i) => i.identifier.toLowerCase() === issueId.toLowerCase())
  const issue = found ?? ({
    id: issueId, identifier: issueId, title: issueId, status: 'Todo',
    priority: 0, labels: [], url: '', createdAt: '', updatedAt: '',
  } as unknown as Issue)
  useDeckDialogs.getState().setPlanDialogIssue(issue)
}
