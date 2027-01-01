/**
 * PAN-8192: rules that give a managed bot work without a person writing to it: at a time, or when something happens.
 * See docs/managed-bots/automation.md.
 *
 * A rule belongs to a bot and a person, never to a conversation, so it goes on when a conversation is archived. Every edit
 * makes a new version, and a version runs only after the operator in person has confirmed exactly that one.
 */
import type { SchedulePreset } from "./conversation-schedule-presets"
import type { ManagedBotPrincipal } from "./managed-bot-authority"
import type { ManagedBotRuntime } from "./managed-bots"
import type { IssueState, PrChecksState } from "./derived-issue-state"
import type { PullRequestState } from "./pull-request-links"

/**
 * `draft`: nobody has confirmed this version. `done`: a one-time rule that has had its time. A removed rule is in no list;
 * its history stays.
 */
export const MANAGED_BOT_RULE_STATES = ["draft", "enabled", "paused", "done", "removed"] as const
export type ManagedBotRuleState = (typeof MANAGED_BOT_RULE_STATES)[number]

export const MANAGED_BOT_RULE_NAME_MAX = 120
export const MANAGED_BOT_RULE_TASK_MAX = 8_000
/** Rules of one person at one bot. */
export const MANAGED_BOT_RULE_MAX = 50
/** An interval lasts from an hour to a week. A cron keeps the distance of 15 minutes every schedule in Overdeck has. */
export const MANAGED_BOT_RULE_INTERVAL_MIN = 60
export const MANAGED_BOT_RULE_INTERVAL_MAX = 7 * 24 * 60

/** When a rule runs. `at` is one moment; a cron is read in its own time zone, also when the clocks change. */
export type ManagedBotRuleSchedule =
  | { readonly kind: "once"; readonly at: string }
  | { readonly kind: "interval"; readonly minutes: number }
  | { readonly kind: "cron"; readonly cron: string; readonly timeZone: string }

export type ManagedBotRuleTrigger = ManagedBotRuleSchedule

/** What a caller may write for a trigger. Presets are kept as a cron. Without `timeZone` it is that of the computer Overdeck runs on. */
export type ManagedBotRuleTriggerInput =
  | ManagedBotRuleTrigger
  | { readonly kind: "cron"; readonly cron: string; readonly timeZone?: string }
  | (SchedulePreset & { readonly timeZone?: string })

/**
 * What Overdeck looks at before a run. It only reads records it has already, and starts no agent. When it does not hold, or
 * cannot be read in time, the run is skipped and the reason is kept.
 */
export type ManagedBotRulePrecheck =
  | { readonly kind: "issue"; readonly issue: string; readonly states: readonly IssueState[] }
  | { readonly kind: "pull-request"; readonly ref: string; readonly states: readonly PullRequestState[]; readonly checks: readonly PrChecksState[] }
  /** The person of the rule has an item at this bot that is not over. */
  | { readonly kind: "open-items" }

/** What a run may do beside answering. Everything that needed the operator's yes before still needs it. */
export const MANAGED_BOT_RULE_ACTIONS = ["items", "tool.call", "issue.start", "workers.start"] as const
export type ManagedBotRuleAction = (typeof MANAGED_BOT_RULE_ACTIONS)[number]

export const MANAGED_BOT_RULE_ACTION_LABELS: Record<ManagedBotRuleAction, string> = {
  items: "Write down and update items",
  "tool.call": "Use the connected tools it is allowed to use",
  "issue.start": "Ask for the start of an issue",
  "workers.start": "Ask for workers on an issue",
}

/**
 * Where a run works and answers. `home`: the private Home of the person. `new`: a new side chat for each run. `chat`: a chat
 * of the person with this bot, with whoever is in it when the operator confirms.
 */
export type ManagedBotRuleDestination = { readonly kind: "home" } | { readonly kind: "new" } | { readonly kind: "chat"; readonly chat: string }

/** What a person or a bot writes for a rule. An edit names only what it changes. */
export interface ManagedBotRuleInput {
  readonly name: string
  readonly trigger: ManagedBotRuleTriggerInput
  readonly task: string
  /** Without it, the project of the destination. */
  readonly project?: string | null
  readonly precheck?: ManagedBotRulePrecheck | null
  readonly actions?: readonly ManagedBotRuleAction[]
  readonly destination?: ManagedBotRuleDestination
}

export interface ManagedBotRuleFields {
  readonly name: string
  readonly trigger: ManagedBotRuleTrigger
  readonly task: string
  readonly projectKey: string | null
  readonly precheck: ManagedBotRulePrecheck | null
  readonly actions: readonly ManagedBotRuleAction[]
  readonly destination: ManagedBotRuleDestination
}

/** What the operator reads before a yes. */
export interface ManagedBotRulePreview {
  readonly when: string
  /** The next times, at most three. `local` is the time on the clock of the rule. */
  readonly nextFires: readonly { readonly at: string; readonly local: string }[]
  /** In plain words; null when every run happens. */
  readonly precheck: string | null
  readonly actions: readonly string[]
  readonly destination: { readonly label: string; readonly readers: readonly string[] }
  readonly runtime: ManagedBotRuntime
  readonly cost: {
    /** Null when nobody can know how often it runs. */
    readonly runsPerWeek: number | null
    /** What an answer of this bot has cost on average; null while it has no answers. */
    readonly usdPerRun: number | null
  }
  /** Names exactly this version, with these readers. The confirmation repeats it. Null for a rule that is not saved. */
  readonly digest: string | null
}

/**
 * - `due`: its time has come, and it is stored. - `claimed`: Overdeck checks whether it may run.
 * - `admitted`: the chat of the bot has it; from here on it is never started again.
 * - `finished`, `failed`, `canceled`: what became of the work. - `skipped`: no agent was called.
 */
export const MANAGED_BOT_RULE_RUN_STATES = ["due", "claimed", "admitted", "finished", "skipped", "failed", "canceled"] as const
export type ManagedBotRuleRunState = (typeof MANAGED_BOT_RULE_RUN_STATES)[number]

export interface ManagedBotRuleRun {
  readonly id: string
  readonly ruleId: string
  readonly ruleVersion: number
  readonly cause: "schedule" | "manual"
  readonly state: ManagedBotRuleRunState
  /** Why it waits, was skipped or failed, as a fixed code. */
  readonly code: string | null
  /** The same in plain words. */
  readonly reason: string | null
  readonly dueAt: string
  readonly updatedAt: string
  /** Null when it has none, or when the reader is not in it. */
  readonly chat: string | null
}

export interface ManagedBotRule extends ManagedBotRuleFields {
  readonly id: string
  readonly botId: string
  readonly botName: string
  readonly state: ManagedBotRuleState
  /** Goes up with every edit. A change names the one it was made for. */
  readonly version: number
  /** The version the operator confirmed last; only this one runs. */
  readonly approvedVersion: number | null
  readonly owner: ManagedBotPrincipal
  readonly mine: boolean
  /** The bot wrote it in a chat with this person. */
  readonly proposedByBot: boolean
  readonly nextFireAt: string | null
  readonly lastRun: ManagedBotRuleRun | null
  readonly createdAt: string
  readonly updatedAt: string
}

/** One line of the history of a rule. */
export interface ManagedBotRuleEvent {
  readonly seq: number
  readonly version: number
  readonly action: string
  readonly to: ManagedBotRuleState
  readonly by: string
  readonly at: string
}

export interface ManagedBotRuleDetail {
  readonly rule: ManagedBotRule
  readonly preview: ManagedBotRulePreview
  /** Newest first, both. */
  readonly runs: readonly ManagedBotRuleRun[]
  readonly history: readonly ManagedBotRuleEvent[]
  /** Whether the reader can confirm it: the operator, from their own sign-in. */
  readonly mayConfirm: boolean
}

/**
 * - `edit`: a new version, which does nothing before it is confirmed. - `enable`: the confirmation of the operator in person.
 * - `run`: once now, for an enabled rule. - `pause`: until it is confirmed again.
 */
export type ManagedBotRuleChange = { readonly operationId: string; readonly version: number } & (
  | ({ readonly action: "edit" } & Partial<ManagedBotRuleInput>)
  | { readonly action: "enable"; readonly digest: string }
  | { readonly action: "pause" | "run" | "remove" }
)

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]

/** The trigger in plain words, for every place that shows a rule. */
export function managedBotRuleWhen(trigger: ManagedBotRuleTrigger): string {
  switch (trigger.kind) {
    case "once": return `Once, at ${trigger.at}`
    case "interval": {
      const { minutes } = trigger
      const [count, unit] = minutes % 1440 === 0 ? [minutes / 1440, "day"] : minutes % 60 === 0 ? [minutes / 60, "hour"] : [minutes, "minute"]
      return count === 1 ? `Every ${unit}` : `Every ${count} ${unit}s`
    }
    case "cron": {
      const [, minute, hour, day] = /^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5|[0-6])$/.exec(trigger.cron) ?? []
      if (minute === undefined || hour === undefined || day === undefined) {
        return trigger.cron === "0 * * * *" ? `Every hour (${trigger.timeZone})` : `On the cron ${trigger.cron} (${trigger.timeZone})`
      }
      const time = `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`
      return `${day === "*" ? "Every day" : day === "1-5" ? "Monday to Friday" : `Every ${WEEKDAYS[Number(day)]}`} at ${time} (${trigger.timeZone})`
    }
  }
}
