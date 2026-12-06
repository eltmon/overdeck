/**
 * How a harness's usage limit is found, shared by the server and the dashboard
 * (PAN-6057 WI-8, D-3; moved here by PAN-6034 so Home can ask before a
 * conversation exists): from its transcript (`claude`, `codex`, `acp`) or, for
 * Kimi Code, which writes no error record, from its pane. Null: no detection
 * (NonGoal for Pi, Muse, prime-agent). A new transcript kind must decide here.
 */
import { getHarnessBehavior, type HarnessTranscriptKind } from "./harness-behavior"

export type UsageLimitDetection = "claude" | "codex" | "acp" | "kimi-pane"
export type TranscriptUsageLimitDetection = Exclude<UsageLimitDetection, "kimi-pane">

const USAGE_LIMIT_READER: Record<HarnessTranscriptKind, UsageLimitDetection | null> = {
  "claude-jsonl": "claude",
  "codex-rollout-jsonl": "codex",
  "acp-jsonl": "acp",
  "kimi-wire-jsonl": "kimi-pane",
  "ohmypi-jsonl": null,
  "muse-jsonl": null,
  "prime-agent-jsonl": null,
}

type HarnessArg = Parameters<typeof getHarnessBehavior>[0]

export function usageLimitDetectionFor(harness: HarnessArg): UsageLimitDetection | null {
  return USAGE_LIMIT_READER[getHarnessBehavior(harness).transcriptKind]
}

/** Whether a harness has usage-limit detection; the usage-limit hold scans only these sessions. */
export function harnessHasUsageLimitReader(harness: HarnessArg): boolean {
  return usageLimitDetectionFor(harness) !== null
}

/**
 * Whether a conversation of this harness can have scheduled messages (PAN-4641
 * D-4): only when the Claude transcript reader reads its limit, because the
 * delivery check reads Claude records only. Home asks this before it offers
 * "when the limit resets" (PAN-6034 FR-13).
 */
export function harnessSupportsScheduledMessages(harness: HarnessArg): boolean {
  return usageLimitDetectionFor(harness) === "claude"
}
