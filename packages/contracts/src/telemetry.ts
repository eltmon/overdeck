import type { ROUTE_KINDS } from "./machines"
import type { Harness } from "./types"
import { TELEMETRY_CLI_VERBS, TELEMETRY_DURATION_BUCKETS } from "./telemetry-cli-verbs"

export { TELEMETRY_CLI_VERBS, TELEMETRY_DURATION_BUCKETS } from "./telemetry-cli-verbs"

export const TELEMETRY_EVENT_NAMES = [
  "dashboard_tab_viewed",
  "agent_spawned",
  "project_created",
  "issue_merged",
  "force_merge_triggered",
  "issue_closed_out",
  "bulk_close_out_initiated",
  "auto_merge_toggled",
  "conversation_forked",
  "plan_approved",
  "plan_changes_requested",
  "agent_question_answered",
  "server_boot",
  "cli_command_run",
  "pipeline_stage_changed",
  "github_quota_sample",
  "github_rate_limited",
  "instance_heartbeat",
  "machine_link_started",
  "machine_link_approved",
  "machine_link_failed",
  "phone_paired",
  "phone_removed",
  "anywhere_channel_opened",
  "relay_usage_sampled",
  "mcp_session_seen",
  "mcp_tool_called",
  "client_request_failed",
  "phone_link_state",
  "phone_channel_open",
  "phone_snapshot_loaded",
] as const

export type TelemetryEventName = typeof TELEMETRY_EVENT_NAMES[number]

const TELEMETRY_HARNESSES = ["claude-code", "pi", "ohmypi", "codex", "acp", "kimi-code", "opencode", "muse", "prime-agent", "grok", "antigravity"] as const satisfies readonly Harness[]

/** PAN-5084: what kind of install reported an event — distinguishes real adoption from CI/test/VM churn. */
export const TELEMETRY_INSTALL_KINDS = ["user", "remote_vm", "dev_checkout", "container"] as const

/**
 * PAN-4264: GitHub quota callers as telemetry values (`-` → `_`). Mirrors
 * `GITHUB_QUOTA_CALLERS` in ./github-quota; a unit test keeps them in step.
 */
const TELEMETRY_GITHUB_CALLERS = [
  "pipeline_membership",
  "pr_cache",
  "pr_sync",
  "ci_repair",
  "issue_poller",
  "close_out",
  "tracker_client",
  "app_rest",
  "quota_sampler",
  "agent",
  "pr_adoption",
  "other",
  "github_state",
  "merge",
  "review",
  "ci_feedback",
  "lifecycle",
  "pr_facts",
  "cli",
  "ui",
  "plan_usage",
  "mirror",
  "github_app",
] as const

/** PAN-5016: route kinds (ROUTE_KINDS in ./machines) plus `stored`, the stored-route probe phase. */
const TELEMETRY_CHANNEL_ROUTES = ["lan", "tailnet", "ssh", "public", "direct", "relay", "stored"] as const satisfies readonly ((typeof ROUTE_KINDS)[number] | "stored")[]

/** PAN-5083: the Overdeck MCP tool names (ALL_TOOLS in src/lib/mcp/server.ts); a unit test keeps them in step. */
const TELEMETRY_MCP_TOOLS = [
  "add_bot_item",
  "add_order_book_epic",
  "add_order_book_issues",
  "add_skill_pack",
  "add_skills",
  "answer_agent_permission",
  "answer_agent_plan",
  "answer_codex_approval",
  "answer_pane_choice",
  "answer_permission",
  "answer_pi_ask",
  "answer_plan",
  "answer_question",
  "archive_conversation",
  "ask_bot",
  "ask_for_account",
  "ask_operator",
  "attach_chat_files",
  "browser_act",
  "browser_annotations",
  "browser_capture",
  "browser_clipboard",
  "browser_close",
  "browser_console",
  "browser_cookies",
  "browser_dev_servers",
  "browser_dialog",
  "browser_download",
  "browser_emulate",
  "browser_evaluate",
  "browser_extensions",
  "browser_intercept",
  "browser_navigate",
  "browser_network",
  "browser_open",
  "browser_pdf",
  "browser_query",
  "browser_record",
  "browser_release",
  "browser_resize",
  "browser_screenshot",
  "browser_set_appearance",
  "browser_snapshot",
  "browser_status",
  "browser_storage",
  "browser_tabs",
  "browser_wait",
  "change_bot_rule",
  "claim_bot_task",
  "create_order_book",
  "delegate_task",
  "delete_scheduled",
  "done",
  "get_order_book",
  "get_plan_usage",
  "handoff",
  "interrupt_conversation",
  "lane_report",
  "lane_start",
  "lane_status",
  "lane_stop",
  "lane_wait",
  "link_machine",
  "link_machine_wait",
  "link_pull_request",
  "list_agents",
  "list_bot_abilities",
  "list_bot_items",
  "list_bot_rules",
  "list_bot_tasks",
  "list_bots",
  "list_conversations",
  "list_machines",
  "list_my_rules",
  "list_order_book_candidates",
  "list_order_books",
  "list_pending_input",
  "list_playbooks",
  "list_pull_request_watches",
  "list_scheduled",
  "list_skill_packs",
  "list_workers",
  "match_capability",
  "memory_add",
  "memory_search",
  "pause_my_rule",
  "playbook_control",
  "playbook_wait",
  "prepare_chat_message",
  "preview_order_book_brief",
  "preview_playbook",
  "preview_skill_pack",
  "propose_rule",
  "read_bot_questions",
  "read_bot_skill",
  "read_bot_work",
  "read_conversation",
  "read_specialist_report",
  "remove_order_book_issue",
  "report_bot_task",
  "request_secret",
  "request_sign_in",
  "resolve_question",
  "resume_conversation",
  "save_bot_rule",
  "schedule_message",
  "schedule_recurring",
  "search_conversations",
  "secret_wait",
  "send_bot_file",
  "send_bot_task",
  "send_message",
  "set_skill_pack",
  "sign_in_wait",
  "start_bot_issue",
  "start_bot_workers",
  "start_conversation",
  "start_issue",
  "start_order_book",
  "start_playbook",
  "start_worker",
  "stop_conversation",
  "suggest_bot_note",
  "task_block",
  "task_cancel",
  "task_claim",
  "task_done",
  "task_status",
  "task_wait",
  "unarchive_conversation",
  "unwatch_pull_request",
  "update_bot_item",
  "update_order_book",
  "update_order_book_issue",
  "update_scheduled",
  "use_connected_tool",
  "wait_ci",
  "wait_job",
  "wait_pull_request",
  "watch_pull_request",
  "worker_report",
] as const

/**
 * PAN-5100: every `ROUTE_SCOPES` path (`src/dashboard/server/route-scopes.ts`),
 * sorted, then `other`. Literal so the type stays a closed union; regenerate with:
 *   grep -oE "path: '[^']*'" src/dashboard/server/route-scopes.ts | sed "s/path: '//; s/'//" | { cat; echo /api/telemetry/client-config; } | LC_ALL=C sort -u
 * Then run npx tsx scripts/generate-telemetry-docs.ts to update docs/TELEMETRY.md.
 */
const TELEMETRY_CLIENT_ROUTES = [
  "/api/activity",
  "/api/activity/feed",
  "/api/agent-directory",
  "/api/agent-directory/log",
  "/api/agent-directory/log/:id",
  "/api/agent-directory/log/:id/cancel",
  "/api/agent-directory/log/export.jsonl",
  "/api/agent-directory/log/summary",
  "/api/agent-directory/match",
  "/api/agent-directory/policy",
  "/api/agent-directory/targets",
  "/api/agent-isolation/settings",
  "/api/agent-requests",
  "/api/agent-requests/:id/sign-in",
  "/api/agent-requests/:id/sign-in/open",
  "/api/agents",
  "/api/agents/:id/answer-question",
  "/api/agents/:id/classify-completion",
  "/api/agents/:id/conversation",
  "/api/agents/:id/conversation/outline",
  "/api/agents/:id/conversation/questions",
  "/api/agents/:id/heartbeat",
  "/api/agents/:id/message",
  "/api/agents/:id/permissions/:requestId/respond",
  "/api/agents/:id/plan-action",
  "/api/agents/:id/plan-checklist",
  "/api/agents/:id/runtime",
  "/api/agents/:id/send-now",
  "/api/agents/:id/skills",
  "/api/agents/:id/stuck",
  "/api/agents/:id/tell",
  "/api/agents/:id/work-complete",
  "/api/backend-restart-recovery",
  "/api/backend-restart-recovery/dismiss",
  "/api/backend-restart-recovery/later",
  "/api/backend-restart-recovery/resume-all",
  "/api/backend-restart-recovery/stop",
  "/api/bot-tasks",
  "/api/bot-tasks/:id",
  "/api/bot-tasks/:id/claim",
  "/api/bot-tasks/:id/report",
  "/api/bot-tasks/inbox",
  "/api/browser/agent-access",
  "/api/browser/agent/act",
  "/api/browser/agent/appearance",
  "/api/browser/agent/capture",
  "/api/browser/agent/clipboard",
  "/api/browser/agent/close",
  "/api/browser/agent/console",
  "/api/browser/agent/cookies",
  "/api/browser/agent/dialog",
  "/api/browser/agent/download",
  "/api/browser/agent/emulate",
  "/api/browser/agent/evaluate",
  "/api/browser/agent/extensions",
  "/api/browser/agent/extensions/:extensionId/reload",
  "/api/browser/agent/intercept",
  "/api/browser/agent/navigate",
  "/api/browser/agent/network",
  "/api/browser/agent/notes",
  "/api/browser/agent/open",
  "/api/browser/agent/pdf",
  "/api/browser/agent/query",
  "/api/browser/agent/recording",
  "/api/browser/agent/release",
  "/api/browser/agent/resize",
  "/api/browser/agent/screenshot",
  "/api/browser/agent/sign-in",
  "/api/browser/agent/sign-in/:id/wait",
  "/api/browser/agent/snapshot",
  "/api/browser/agent/status",
  "/api/browser/agent/storage",
  "/api/browser/agent/tabs",
  "/api/browser/agent/wait",
  "/api/browser/captures",
  "/api/browser/captures/:name",
  "/api/browser/captures/:name/reveal",
  "/api/browser/captures/prune",
  "/api/browser/closed-tabs",
  "/api/browser/closed-tabs/:closedTabId",
  "/api/browser/cookie-import/:checkId",
  "/api/browser/cookie-import/:checkId/run",
  "/api/browser/cookie-import/check",
  "/api/browser/cookie-import/open-full-disk-access",
  "/api/browser/cookie-import/sources",
  "/api/browser/dev-servers",
  "/api/browser/dev-servers/stop",
  "/api/browser/engine/install",
  "/api/browser/extensions",
  "/api/browser/extensions/:extensionId",
  "/api/browser/extensions/:extensionId/icon",
  "/api/browser/extensions/:extensionId/options",
  "/api/browser/extensions/:extensionId/profiles/:profileId",
  "/api/browser/extensions/:extensionId/reload",
  "/api/browser/extensions/:extensionId/update",
  "/api/browser/extensions/check-updates",
  "/api/browser/extensions/preview",
  "/api/browser/extensions/settings",
  "/api/browser/history",
  "/api/browser/history/:entryId",
  "/api/browser/open-tabs",
  "/api/browser/open-tabs/close-finished",
  "/api/browser/passwords/:profileId/entries",
  "/api/browser/passwords/:profileId/entries/:entryId",
  "/api/browser/passwords/:profileId/entries/:entryId/reveal",
  "/api/browser/passwords/:profileId/import/browser",
  "/api/browser/passwords/:profileId/import/csv",
  "/api/browser/passwords/:profileId/never",
  "/api/browser/passwords/import/sources",
  "/api/browser/passwords/reauth",
  "/api/browser/passwords/status",
  "/api/browser/profile-bindings",
  "/api/browser/profiles",
  "/api/browser/profiles/:profileId",
  "/api/browser/profiles/:profileId/clear-cookies",
  "/api/browser/settings",
  "/api/browser/sites",
  "/api/browser/sites/certificates/:id",
  "/api/browser/sites/display",
  "/api/browser/sites/permissions",
  "/api/browser/status",
  "/api/browser/tabs",
  "/api/browser/tabs/:tabId",
  "/api/browser/tabs/:tabId/certificate/trust",
  "/api/browser/tabs/:tabId/design/capture",
  "/api/browser/tabs/:tabId/devtools",
  "/api/browser/tabs/:tabId/downloads/:downloadId",
  "/api/browser/tabs/:tabId/downloads/:downloadId/cancel",
  "/api/browser/tabs/:tabId/downloads/:downloadId/reveal",
  "/api/browser/tabs/:tabId/drop/:dropId",
  "/api/browser/tabs/:tabId/file-chooser/:chooserId",
  "/api/browser/tabs/:tabId/history",
  "/api/browser/tabs/:tabId/load",
  "/api/browser/tabs/:tabId/navigate",
  "/api/browser/tabs/:tabId/note-images",
  "/api/browser/tabs/:tabId/notes",
  "/api/browser/tabs/:tabId/notes/:noteId",
  "/api/browser/tabs/:tabId/notes/:noteId/screenshot",
  "/api/browser/tabs/:tabId/notes/prepare",
  "/api/browser/tabs/:tabId/permission",
  "/api/browser/tabs/:tabId/recording",
  "/api/browser/tabs/:tabId/reload",
  "/api/browser/tabs/:tabId/render",
  "/api/browser/tabs/:tabId/reopen",
  "/api/browser/tabs/:tabId/screenshot",
  "/api/browser/tabs/:tabId/share-artifact",
  "/api/budgets/holds",
  "/api/budgets/holds/:id/resume",
  "/api/connection-breaks",
  "/api/connectors/self",
  "/api/conversation-drafts/:draftId/delete-image",
  "/api/conversation-drafts/:draftId/upload-image",
  "/api/conversations",
  "/api/conversations/:id",
  "/api/conversations/:id/codex-approval",
  "/api/conversations/:id/pane-choice",
  "/api/conversations/:id/permission",
  "/api/conversations/:id/pi-ask-answer",
  "/api/conversations/:name/abort",
  "/api/conversations/:name/about",
  "/api/conversations/:name/archive",
  "/api/conversations/:name/archived-children",
  "/api/conversations/:name/attachments/:file",
  "/api/conversations/:name/bookmarks",
  "/api/conversations/:name/changes",
  "/api/conversations/:name/changes/lines",
  "/api/conversations/:name/compact",
  "/api/conversations/:name/compact-and-send",
  "/api/conversations/:name/control-ack",
  "/api/conversations/:name/delete-image",
  "/api/conversations/:name/diffs",
  "/api/conversations/:name/diffs/:turnId",
  "/api/conversations/:name/diffs/full",
  "/api/conversations/:name/diffs/vs-main",
  "/api/conversations/:name/files",
  "/api/conversations/:name/files/open",
  "/api/conversations/:name/issue",
  "/api/conversations/:name/kickoff",
  "/api/conversations/:name/message",
  "/api/conversations/:name/message-locator",
  "/api/conversations/:name/message/cancel",
  "/api/conversations/:name/messages",
  "/api/conversations/:name/outline",
  "/api/conversations/:name/plan-action",
  "/api/conversations/:name/preview-ports",
  "/api/conversations/:name/pull-requests",
  "/api/conversations/:name/pull-requests/sync",
  "/api/conversations/:name/questions",
  "/api/conversations/:name/read-state",
  "/api/conversations/:name/release",
  "/api/conversations/:name/release/complete",
  "/api/conversations/:name/release/transfer/:transferId",
  "/api/conversations/:name/release/undo",
  "/api/conversations/:name/restart",
  "/api/conversations/:name/result",
  "/api/conversations/:name/result/open",
  "/api/conversations/:name/result/picture",
  "/api/conversations/:name/result/tab",
  "/api/conversations/:name/resume",
  "/api/conversations/:name/rewind",
  "/api/conversations/:name/rewind/options",
  "/api/conversations/:name/scheduled-messages",
  "/api/conversations/:name/scheduled-messages/:id",
  "/api/conversations/:name/schedules",
  "/api/conversations/:name/schedules/:id",
  "/api/conversations/:name/send-now",
  "/api/conversations/:name/sign-in",
  "/api/conversations/:name/skills",
  "/api/conversations/:name/stop",
  "/api/conversations/:name/switch-model",
  "/api/conversations/:name/thinking-level",
  "/api/conversations/:name/tool-body/:toolUseId",
  "/api/conversations/:name/tool-body/:toolUseId/pictures/:index",
  "/api/conversations/:name/unarchive",
  "/api/conversations/:name/upload-image",
  "/api/conversations/archived",
  "/api/conversations/auto-settle-on-merge",
  "/api/conversations/pending-input",
  "/api/costs/display-currency",
  "/api/costs/managed-bots",
  "/api/costs/request-digest",
  "/api/costs/summary",
  "/api/disk-alert",
  "/api/epics",
  "/api/epics/:key",
  "/api/epics/:key/answers",
  "/api/epics/:key/items",
  "/api/epics/:key/items/:id",
  "/api/epics/:key/items/:id/deployed",
  "/api/explorer/download",
  "/api/explorer/edit-workspaces/:workspaceId",
  "/api/explorer/edit-workspaces/:workspaceId/changes",
  "/api/explorer/edit-workspaces/:workspaceId/discard",
  "/api/explorer/edit-workspaces/:workspaceId/merge",
  "/api/explorer/edit-workspaces/:workspaceId/pr",
  "/api/explorer/outside",
  "/api/explorer/outside/folders",
  "/api/explorer/outside/open",
  "/api/explorer/upload",
  "/api/fleet/conversations",
  "/api/fleet/issues/:id/activity",
  "/api/fleet/issues/:id/start",
  "/api/fleet/machines",
  "/api/fleet/needs-you",
  "/api/fleet/placement",
  "/api/fleet/search",
  "/api/fleet/workers",
  "/api/fleet/workers/:id/stop",
  "/api/flywheel/status",
  "/api/github/app",
  "/api/github/ci/:owner/:repo",
  "/api/github/ci/:owner/:repo/wait",
  "/api/github/discussions/:owner/:repo/:number",
  "/api/github/identities",
  "/api/github/local-state",
  "/api/github/organizations",
  "/api/github/organizations/repositories",
  "/api/github/organizations/star",
  "/api/github/pull-requests/:owner/:repo/:number",
  "/api/github/pull-requests/:owner/:repo/:number/wait",
  "/api/github/pull-requests/by-issue/:issueId",
  "/api/harness-auto-update",
  "/api/home-view",
  "/api/hooks/permission-event",
  "/api/hooks/turn-complete",
  "/api/hooks/user-prompt-submit",
  "/api/internal/agents/:id/permissions/request",
  "/api/issue-homes",
  "/api/issues",
  "/api/issues/:id",
  "/api/issues/:id/activity",
  "/api/issues/:id/check-runs",
  "/api/issues/:id/complete-planning",
  "/api/issues/:id/conversations",
  "/api/issues/:id/costs",
  "/api/issues/:id/members",
  "/api/issues/:id/workspace",
  "/api/issues/resource-allocated",
  "/api/issues/states",
  "/api/lanes",
  "/api/lanes/:name",
  "/api/lanes/:name/stop",
  "/api/machines/conversations",
  "/api/machines/dev-servers",
  "/api/machines/dev-servers/stop",
  "/api/machines/heartbeat",
  "/api/machines/issue-activity",
  "/api/machines/needs-you",
  "/api/machines/projects",
  "/api/machines/projects/:key/file",
  "/api/machines/projects/:key/source",
  "/api/machines/self",
  "/api/machines/work/bot-handoffs",
  "/api/machines/work/bot-handoffs/:id",
  "/api/machines/work/bot-handoffs/:id/cancel",
  "/api/machines/work/bot-handoffs/:id/delete",
  "/api/machines/work/bot-handoffs/check",
  "/api/machines/work/bot-turns",
  "/api/machines/work/bot-turns/:id",
  "/api/machines/work/bot-turns/stop",
  "/api/machines/work/bot-turns/delete",
  "/api/machines/work/conversations",
  "/api/machines/work/issues/:id/start",
  "/api/machines/work/lanes",
  "/api/machines/work/lanes/:name/reap",
  "/api/machines/work/lanes/:name/status",
  "/api/machines/work/projects",
  "/api/machines/work/projects/:jobId",
  "/api/machines/work/workers",
  "/api/managed-bots",
  "/api/managed-bots/:id/abilities",
  "/api/managed-bots/:id/chats",
  "/api/managed-bots/:id/context",
  "/api/managed-bots/:id/items",
  "/api/managed-bots/:id/limits",
  "/api/managed-bots/:id/members",
  "/api/managed-bots/:id/memory",
  "/api/managed-bots/:id/requests",
  "/api/managed-bots/:id/rules",
  "/api/managed-bots/:id/rules/preview",
  "/api/managed-bots/:id/shared",
  "/api/managed-bots/:id/shared/events",
  "/api/managed-bots/:id/specialist",
  "/api/managed-bots/:id/work",
  "/api/managed-bots/abilities",
  "/api/managed-bots/abilities/skill",
  "/api/managed-bots/authority",
  "/api/managed-bots/chats",
  "/api/managed-bots/chats/:id",
  "/api/managed-bots/chats/:id/files",
  "/api/managed-bots/chats/:id/invite",
  "/api/managed-bots/chats/:id/messages",
  "/api/managed-bots/chats/:id/remove",
  "/api/managed-bots/chats/:id/state",
  "/api/managed-bots/effects",
  "/api/managed-bots/effects/:id/decide",
  "/api/managed-bots/files/:id",
  "/api/managed-bots/find",
  "/api/managed-bots/grants/:id/revoke",
  "/api/managed-bots/handoffs",
  "/api/managed-bots/handoffs/:id",
  "/api/managed-bots/handoffs/:id/cancel",
  "/api/managed-bots/invites/accept",
  "/api/managed-bots/items",
  "/api/managed-bots/items/:id",
  "/api/managed-bots/items/:id/change",
  "/api/managed-bots/items/:id/state",
  "/api/managed-bots/jobs/:id",
  "/api/managed-bots/jobs/:id/stop",
  "/api/managed-bots/habits",
  "/api/managed-bots/layout",
  "/api/managed-bots/memory/:id",
  "/api/managed-bots/memory/:id/change",
  "/api/managed-bots/rooms",
  "/api/managed-bots/rooms/:id",
  "/api/managed-bots/rooms/:id/files",
  "/api/managed-bots/rooms/:id/posts",
  "/api/managed-bots/rooms/:id/stop",
  "/api/managed-bots/rooms/:id/delete",
  "/api/managed-bots/rooms/candidates",
  "/api/managed-bots/rooms/files/:id",
  "/api/managed-bots/rules",
  "/api/managed-bots/rules/:id",
  "/api/managed-bots/rules/:id/change",
  "/api/managed-bots/rules/rooms",
  "/api/managed-bots/shared",
  "/api/managed-bots/shared/:id",
  "/api/managed-bots/specialist",
  "/api/managed-bots/suggestions",
  "/api/managed-bots/suggestions/:id/decide",
  "/api/managed-bots/tools/:id/revoke",
  "/api/managed-bots/work",
  "/api/managed-bots/work/:id",
  "/api/managed-bots/work/:id/stop",
  "/api/managed-bots/work/targets",
  "/api/memory/inject",
  "/api/memory/session/start",
  "/api/memory/turn",
  "/api/needs-you",
  "/api/needs-you/feeds",
  "/api/network/resume-held",
  "/api/network/status",
  "/api/notifications/pause",
  "/api/orders",
  "/api/orders/:id",
  "/api/orders/:id/items",
  "/api/orders/:id/items/:issue",
  "/api/orders/:id/preview-brief",
  "/api/orders/:id/start",
  "/api/orders/backlog-candidates",
  "/api/orders/from-epic",
  "/api/page-status",
  "/api/palette/search",
  "/api/phones/self",
  "/api/phones/self/appearance",
  "/api/phones/self/notification-preferences",
  "/api/phones/self/push-key",
  "/api/pipeline/membership",
  "/api/plan-homes/:project/repair",
  "/api/plan-homes/drift",
  "/api/plan-usage",
  "/api/plan-usage/refresh",
  "/api/plan-usage/tightest",
  "/api/playbooks",
  "/api/playbooks/preview",
  "/api/playbooks/runs",
  "/api/playbooks/runs/:id",
  "/api/playbooks/runs/:id/cancel",
  "/api/playbooks/runs/:id/retry",
  "/api/playbooks/runs/:id/wait",
  "/api/projects/:projectKey/acceptance",
  "/api/projects/:projectKey/acceptance/:issueId/:evaluationId/evidence",
  "/api/projects/:projectKey/acceptance/:issueId/:evaluationId/follow-up",
  "/api/projects/:projectKey/acceptance/:issueId/:evaluationId/replay",
  "/api/projects/:projectKey/delivery-metrics",
  "/api/projects/:projectKey/delivery-metrics/review-activity",
  "/api/projects/:projectKey/feedback",
  "/api/projects/:projectKey/feedback/import",
  "/api/projects/:projectKey/feedback/manual",
  "/api/projects/:projectKey/feedback/proposals/:proposalId/approve",
  "/api/projects/:projectKey/feedback/proposals/:proposalId/dismiss",
  "/api/projects/:projectKey/feedback/proposals/:proposalId/split",
  "/api/projects/:projectKey/feedback/sources/:sourceId/preview",
  "/api/projects/:projectKey/feedback/sources/:sourceId/purge",
  "/api/projects/:projectKey/issue-tracker",
  "/api/projects/:projectKey/issues",
  "/api/projects/:projectKey/map-impact",
  "/api/projects/:projectKey/maps",
  "/api/projects/:projectKey/maps/:mapName",
  "/api/projects/:projectKey/timelapse",
  "/api/projects/:projectKey/timelapse/export.html",
  "/api/projects/feedback-enabled",
  "/api/pull-requests",
  "/api/pull-requests/conversations",
  "/api/push/history",
  "/api/questions",
  "/api/questions/:id/answer",
  "/api/questions/:id/dismiss",
  "/api/questions/:id/resolve",
  "/api/registered-projects",
  "/api/registered-projects/freshness",
  "/api/registered-projects/news",
  "/api/registered-projects/news/seen",
  "/api/registered-projects/personal",
  "/api/registered-projects/personal/change",
  "/api/registered-projects/personal/filters",
  "/api/registered-projects/personal/open",
  "/api/registered-projects/personal/star",
  "/api/registered-projects/refresh",
  "/api/resources/actions/execute",
  "/api/resources/actions/preview",
  "/api/self/chat-answer-files",
  "/api/self/chat-messages",
  "/api/self/cli",
  "/api/self/done",
  "/api/self/handoff",
  "/api/self/jobs/:id",
  "/api/self/jobs/:id/wait",
  "/api/self/lanes",
  "/api/self/lanes/report",
  "/api/self/lanes/wait",
  "/api/self/machine-link-requests",
  "/api/self/machine-link-requests/:id/wait",
  "/api/self/mcp-tools",
  "/api/self/memory/facts",
  "/api/self/memory/search",
  "/api/self/pull-request-watches",
  "/api/self/pull-request-watches/:id",
  "/api/self/pull-requests",
  "/api/self/secret-requests",
  "/api/self/secret-requests/:id/wait",
  "/api/self/skills",
  "/api/self/tasks/block",
  "/api/self/tasks/claim",
  "/api/self/tasks/done",
  "/api/self/worker-report",
  "/api/self/workers",
  "/api/self/workers/:id",
  "/api/self/workers/:id/files/:name",
  "/api/self/workers/:id/stop",
  "/api/self/workers/:id/wait",
  "/api/settings/resolved",
  "/api/shutdown",
  "/api/shutdown/cancel",
  "/api/shutdown/force-all",
  "/api/shutdown/force-stop",
  "/api/shutdown/preview",
  "/api/skills/overrides",
  "/api/skills/packs",
  "/api/skills/packs/available",
  "/api/skills/packs/preview",
  "/api/skills/running-conversations",
  "/api/specialists/:name/auto-complete",
  "/api/start-account",
  "/api/telemetry/client-config",
  "/api/things",
  "/api/tickets/:key/work",
  "/api/to-approve",
  "/api/to-approve/:id/answer-first",
  "/api/to-approve/:id/approve",
  "/api/to-approve/:id/automatic",
  "/api/to-approve/:id/decline",
  "/api/to-approve/:id/files/:n",
  "/api/to-approve/:id/hold",
  "/api/to-approve/notice-seen",
  "/api/to-approve/people",
  "/api/trial",
  "/api/trial/delete",
  "/api/trial/end",
  "/api/trial/keep",
  "/api/trial/start",
  "/api/ui/open",
  "/api/usage-limit-hold",
  "/api/usage-limit-hold/:id/auto-continue",
  "/api/usage-limit-hold/:id/resume",
  "/api/usage-limit-hold/resume-all",
  "/api/usage-limit-hold/stop",
  "/api/usage/spend",
  "/api/usage/window-issues",
  "/api/versions/self",
  "/api/versions/self/update",
  "/api/waiting-start",
  "/api/workers",
  "/api/workers/:id/files/:name",
  "/api/workers/:id/status",
  "/api/workers/:id/stop",
  "/api/workspace-registry/:id/timelapse",
  "/api/workspace-registry/:id/timelapse/export.html",
  "/events/stream",
  "/events/version",
  "other",
] as const

/**
 * PAN-5100: the distinct first segments after `/api/` of every `NO_LOSS_MATRIX`
 * HTTP surface whose disposition is not `DELETE` (`tests/unit/lib/overdeck/no-loss-matrix.ts`),
 * plus `events` and `telemetry`, sorted, then `other`.
 */
const TELEMETRY_CLIENT_ROUTE_AREAS = [
  "access-tokens",
  "account",
  "activity",
  "admin",
  "agent-directory",
  "agent-isolation",
  "agent-requests",
  "agents",
  "anywhere",
  "artifacts",
  "autopreso",
  "backend-restart-recovery",
  "backlog",
  "boot-reconciliation",
  "bot-tasks",
  "browser",
  "budgets",
  "cache",
  "cache-status",
  "claude-code",
  "cliproxy",
  "cloister",
  "color-themes",
  "command-deck",
  "commands",
  "computer-use",
  "connection-breaks",
  "connectors",
  "context",
  "conversation-drafts",
  "conversations",
  "costs",
  "dashboard",
  "deacon",
  "deft",
  "deploy",
  "dev",
  "devices",
  "diagnostics",
  "diffs",
  "directory",
  "discovered-sessions",
  "disk-alert",
  "effort",
  "environment",
  "epics",
  "events",
  "explorer",
  "fleet",
  "flywheel",
  "fs",
  "git-activity",
  "github",
  "github-quota",
  "godview",
  "harness-auto-update",
  "health",
  "home-view",
  "hooks",
  "internal",
  "issue-homes",
  "issues",
  "jev",
  "joins",
  "knowledge-viewer",
  "lanes",
  "linear-mcp-auth",
  "linked-conversations",
  "machines",
  "managed-bots",
  "mcp",
  "mcp-oauth",
  "memory",
  "merge-queue",
  "merge-train",
  "metrics",
  "model-presets",
  "models",
  "needs-you",
  "network",
  "notifications",
  "no-resume-mode",
  "orders",
  "page-status",
  "pairing",
  "palette",
  "parked",
  "peer-owners",
  "phones",
  "pipeline",
  "plan-homes",
  "plan-usage",
  "planning",
  "playbooks",
  "prereqs",
  "prerequisites",
  "project-mappings",
  "projects",
  "pull-requests",
  "push",
  "questions",
  "rally",
  "registered-projects",
  "registry",
  "remote",
  "resources",
  "restart-gate",
  "resume-all",
  "review",
  "self",
  "semgrep",
  "session-trees",
  "settings",
  "shadow",
  "share-probe",
  "shares",
  "show",
  "shutdown",
  "sign-in",
  "skills",
  "specialists",
  "start-account",
  "sync-status",
  "system",
  "tailscale",
  "team",
  "telemetry",
  "terminals",
  "things",
  "tickets",
  "tiered",
  "to-approve",
  "tracker-status",
  "trackers",
  "trial",
  "triggers",
  "tts",
  "ui",
  "update",
  "usage",
  "usage-limit-hold",
  "vault",
  "velocity",
  "version",
  "versions",
  "voice",
  "waiting-start",
  "webhooks",
  "workers",
  "workspace-registry",
  "workspace-stack-health",
  "workspaces",
  "other",
] as const

export const TELEMETRY_PROPERTY_DOMAINS = {
  agent_spawn_mode: ["spawn-and-send", "spawn-work-and-send"],
  answer_type: ["custom", "selection", "note", "selection+note"],
  auto_merge_variant: ["segmented", "badge"],
  boolean: [false, true],
  channel_error_class: ["none", "unreachable", "identity_refused", "unknown_peer", "unsupported", "no_relay_plan", "descriptor_failed", "wrong_machine", "heartbeat_failed", "revoked"],
  channel_identity_detail: ["none", "short", "long", "decrypt"],
  channel_open_attempt: ["first", "retry"],
  channel_open_result: ["ok", "responder_closed", "identity", "removed", "pairing_refused", "outdated", "timeout", "protocol", "unreachable", "busy", "aborted", "directory_offline", "no_path", "other"],
  channel_route: TELEMETRY_CHANNEL_ROUTES,
  cli_verb: TELEMETRY_CLI_VERBS,
  client_route: TELEMETRY_CLIENT_ROUTES,          // every ROUTE_SCOPES path, sorted, then "other"
  client_route_area: TELEMETRY_CLIENT_ROUTE_AREAS, // sorted areas (D-7), then "other"
  close_out_variant: ["card", "inspector"],
  count_bucket: ["0", "1-2", "3-5", "6-10", "11+"],
  dashboard_tab: [
    "home",
    "pipeline",
    "kanban",
    "command-deck",
    "agents",
    "flywheel",
    "orders",
    "backlog",
    "resources",
    "knowledge",
    "skills",
    "context",
    "health",
    "activity",
    "metrics",
    "usage",
    "autopreso",
    "settings",
    "god-view",
    "deacon",
    "sessions",
    "awaiting-merge",
    "workspace-new",
    "project-new",
    "project-browse",
    "workspace",
    "workspaces",
    "projects",
    "epic",
    "loop",
    "bots",
    "feedback",
  ],
  decision_subject: ["agent", "conversation"],
  duration_bucket: TELEMETRY_DURATION_BUCKETS,
  forge: ["github", "gitlab"],
  fork_kind: ["summary", "handoff", "plain"],
  github_caller: TELEMETRY_GITHUB_CALLERS,
  harness: TELEMETRY_HARNESSES,
  http_method: ["GET", "POST", "PUT", "PATCH", "DELETE", "other"],
  install_kind: TELEMETRY_INSTALL_KINDS,
  issue_count_bucket: ["0", "1-9", "10-99", "100-999", "1000+"],
  link_failure_reason: ["bad_pairing_url", "unreachable", "pairing_refused", "unsupported", "identity_mismatch", "exchange_failed", "grant_refused", "offline", "approval_refused", "approval_failed", "other"],
  link_method: ["pairing_code", "ssh", "fly", "directory_approval", "other"],
  link_reason: ["none", "offline", "no_path", "unreachable", "removed", "pairing_refused", "identity_mismatch", "unsupported", "channel_failed", "delayed", "restarting", "unauthorized", "resume", "other"],
  link_route: ["direct", "relay", "unknown"],
  link_side: ["requester", "approver"],
  link_state: ["failed", "dropped", "recovered", "route_changed"],
  load_wait_bucket: ["under_1s", "1s-4s", "5s-9s", "10s-19s", "20s-59s", "60s+"],
  mcp_auth: ["agent_token", "oauth", "access_token", "connector"],
  mcp_client: ["claude_code", "codex", "cursor", "vscode", "chatgpt", "grok", "hermes", "openclaw", "gemini", "opencode", "kimi", "overdeck_connector", "other"],
  mcp_protocol: ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07", "other"],
  mcp_surface: ["dashboard_http", "public_http", "stdio", "connector_http", "connector_stdio"],
  mcp_tool: TELEMETRY_MCP_TOOLS,
  merge_kind: ["pipeline"],
  model_family: ["claude", "gpt", "gemini", "kimi", "minimax", "glm", "mimo", "other"],
  phone_removed_by: ["operator", "phone"],
  pipeline_stage: ["work_done", "review_passed", "verification_passed", "merged", "closed_out"],
  // "clone" ships with PAN-3836; without it the dimension cannot show whether
  // cloning is actually used, which is the reason the event carries a mode.
  project_mode: ["clone", "existing", "new"],
  quota_points_bucket: ["0", "1-49", "50-199", "200-499", "500-999", "1000-2499", "2500+"],
  quota_remaining_bucket: ["0", "1-99", "100-499", "500-999", "1000-2499", "2500+", "unknown"],
  rate_limit_kind: ["primary", "secondary"],
  recovery_bucket: ["none", "under_1s", "1s-4s", "5s-14s", "15s-59s", "60s+"],
  relay_bytes_bucket: ["under_1mb", "1mb-9mb", "10mb-99mb", "100mb-999mb", "1gb+"],
  request_status: ["400", "401", "403", "404", "408", "409", "413", "422", "429", "other_4xx", "500", "502", "503", "504", "other_5xx", "network", "timeout", "aborted"],
  snapshot_source: ["cache", "cache_stripped", "live"],
  telemetry_client: ["phone", "desktop"],
} as const

export type TelemetryPropertyDomainName = keyof typeof TELEMETRY_PROPERTY_DOMAINS

export const TELEMETRY_EVENT_CATALOG = {
  dashboard_tab_viewed: { tab: "dashboard_tab" },
  agent_spawned: { spawn_mode: "agent_spawn_mode", has_message: "boolean" },
  project_created: { mode: "project_mode" },
  issue_merged: { merge_kind: "merge_kind" },
  force_merge_triggered: { forge: "forge" },
  issue_closed_out: { variant: "close_out_variant" },
  bulk_close_out_initiated: { issue_count: "count_bucket" },
  auto_merge_toggled: { auto_merge: "boolean", variant: "auto_merge_variant" },
  conversation_forked: {
    fork_intent: "fork_kind",
    fork_mode: "fork_kind",
    fast_summary: "boolean",
    launch_harness: "harness",
    fresh_start: "boolean",
  },
  plan_approved: { subject_kind: "decision_subject" },
  plan_changes_requested: { subject_kind: "decision_subject" },
  agent_question_answered: {
    subject_kind: "decision_subject",
    answer_type: "answer_type",
    question_count: "count_bucket",
  },
  server_boot: { project_count: "count_bucket", active_agent_count: "count_bucket" },
  cli_command_run: { verb: "cli_verb", ok: "boolean", duration_ms: "duration_bucket" },
  pipeline_stage_changed: { stage: "pipeline_stage", harness: "harness", model: "model_family" },
  github_quota_sample: {
    graphql_pipeline_membership: "quota_points_bucket",
    rest_pipeline_membership: "quota_points_bucket",
    graphql_pr_cache: "quota_points_bucket",
    rest_pr_cache: "quota_points_bucket",
    graphql_pr_sync: "quota_points_bucket",
    rest_pr_sync: "quota_points_bucket",
    graphql_ci_repair: "quota_points_bucket",
    rest_ci_repair: "quota_points_bucket",
    graphql_issue_poller: "quota_points_bucket",
    rest_issue_poller: "quota_points_bucket",
    graphql_close_out: "quota_points_bucket",
    rest_close_out: "quota_points_bucket",
    graphql_tracker_client: "quota_points_bucket",
    rest_tracker_client: "quota_points_bucket",
    graphql_app_rest: "quota_points_bucket",
    rest_app_rest: "quota_points_bucket",
    graphql_agent: "quota_points_bucket",
    rest_agent: "quota_points_bucket",
    graphql_other: "quota_points_bucket",
    rest_other: "quota_points_bucket",
    graphql_unattributed: "quota_points_bucket",
    min_remaining_graphql: "quota_remaining_bucket",
    min_remaining_rest: "quota_remaining_bucket",
    primary_limit_errors: "count_bucket",
    secondary_limit_errors: "count_bucket",
  },
  github_rate_limited: { caller: "github_caller", kind: "rate_limit_kind", own_usage_low: "boolean" },
  instance_heartbeat: { project_count: "count_bucket", active_agent_count: "count_bucket", dashboard_running: "boolean" },
  machine_link_started: { method: "link_method" },
  machine_link_approved: { method: "link_method", side: "link_side" },
  machine_link_failed: { method: "link_method", side: "link_side", reason: "link_failure_reason" },
  phone_paired: { replaced_previous: "boolean" },
  phone_removed: { by: "phone_removed_by" },
  anywhere_channel_opened: { route: "channel_route", ok: "boolean", error_class: "channel_error_class" },
  relay_usage_sampled: { bytes: "relay_bytes_bucket" },
  mcp_session_seen: { mcp_surface: "mcp_surface", mcp_protocol: "mcp_protocol", mcp_client: "mcp_client", mcp_auth: "mcp_auth" },
  mcp_tool_called: { mcp_surface: "mcp_surface", mcp_client: "mcp_client", mcp_tool: "mcp_tool" },
  client_request_failed: { client: "telemetry_client", route: "client_route", route_area: "client_route_area", method: "http_method", status: "request_status" },
  phone_link_state: { state: "link_state", reason: "link_reason", route: "link_route", recover_time: "recovery_bucket" },
  phone_channel_open: { result: "channel_open_result", route: "link_route", attempt: "channel_open_attempt", identity_detail: "channel_identity_detail" },
  phone_snapshot_loaded: { source: "snapshot_source", issue_count: "issue_count_bucket", active_issue_count: "issue_count_bucket", wait: "load_wait_bucket", route: "link_route" },
} as const satisfies Record<TelemetryEventName, Record<string, TelemetryPropertyDomainName>>

type TelemetryPropertyValue<Domain extends TelemetryPropertyDomainName> =
  (typeof TELEMETRY_PROPERTY_DOMAINS)[Domain][number]

type EventProperties<Event extends TelemetryEventName> = {
  readonly [Property in keyof (typeof TELEMETRY_EVENT_CATALOG)[Event]]:
    TelemetryPropertyValue<(typeof TELEMETRY_EVENT_CATALOG)[Event][Property] & TelemetryPropertyDomainName>
}

export type TelemetryCountBucket = TelemetryPropertyValue<"count_bucket">
export type TelemetryDurationBucket = TelemetryPropertyValue<"duration_bucket">
export type TelemetryDecisionSubjectKind = TelemetryPropertyValue<"decision_subject">
export type TelemetryModelFamily = TelemetryPropertyValue<"model_family">
export type TelemetryCliVerb = TelemetryPropertyValue<"cli_verb">
export type TelemetryDashboardTab = TelemetryPropertyValue<"dashboard_tab">

export type DashboardTabViewedProperties = EventProperties<"dashboard_tab_viewed">
export type AgentSpawnedProperties = EventProperties<"agent_spawned">
export type ProjectCreatedProperties = EventProperties<"project_created">
export type IssueMergedProperties = EventProperties<"issue_merged">
export type ForceMergeTriggeredProperties = EventProperties<"force_merge_triggered">
export type IssueClosedOutProperties = EventProperties<"issue_closed_out">
export type BulkCloseOutInitiatedProperties = EventProperties<"bulk_close_out_initiated">
export type AutoMergeToggledProperties = EventProperties<"auto_merge_toggled">
export type ConversationForkedProperties = EventProperties<"conversation_forked">
export type PlanApprovedProperties = EventProperties<"plan_approved">
export type PlanChangesRequestedProperties = EventProperties<"plan_changes_requested">
export type AgentQuestionAnsweredProperties = EventProperties<"agent_question_answered">
export type ServerBootProperties = EventProperties<"server_boot">
export type CliCommandRunProperties = EventProperties<"cli_command_run">
export type PipelineStageChangedProperties = EventProperties<"pipeline_stage_changed">
export type GitHubQuotaSampleProperties = EventProperties<"github_quota_sample">
export type GitHubRateLimitedProperties = EventProperties<"github_rate_limited">
export type InstanceHeartbeatProperties = EventProperties<"instance_heartbeat">
export type MachineLinkStartedProperties = EventProperties<"machine_link_started">
export type MachineLinkApprovedProperties = EventProperties<"machine_link_approved">
export type MachineLinkFailedProperties = EventProperties<"machine_link_failed">
export type PhonePairedProperties = EventProperties<"phone_paired">
export type PhoneRemovedProperties = EventProperties<"phone_removed">
export type AnywhereChannelOpenedProperties = EventProperties<"anywhere_channel_opened">
export type RelayUsageSampledProperties = EventProperties<"relay_usage_sampled">
export type McpSessionSeenProperties = EventProperties<"mcp_session_seen">
export type McpToolCalledProperties = EventProperties<"mcp_tool_called">
export type TelemetryClient = TelemetryPropertyValue<"telemetry_client">
export type TelemetryClientRoute = TelemetryPropertyValue<"client_route">
export type TelemetryClientRouteArea = TelemetryPropertyValue<"client_route_area">
export type TelemetryHttpMethod = TelemetryPropertyValue<"http_method">
export type TelemetryRequestStatus = TelemetryPropertyValue<"request_status">
export type TelemetryLinkState = TelemetryPropertyValue<"link_state">
export type TelemetryLinkReason = TelemetryPropertyValue<"link_reason">
export type TelemetryLinkRoute = TelemetryPropertyValue<"link_route">
export type TelemetryRecoveryBucket = TelemetryPropertyValue<"recovery_bucket">
export type ClientRequestFailedProperties = EventProperties<"client_request_failed">
export type PhoneLinkStateProperties = EventProperties<"phone_link_state">
export type PhoneChannelOpenProperties = EventProperties<"phone_channel_open">
export type PhoneSnapshotLoadedProperties = EventProperties<"phone_snapshot_loaded">
export type TelemetryChannelOpenResult = TelemetryPropertyValue<"channel_open_result">
export type TelemetryChannelIdentityDetail = TelemetryPropertyValue<"channel_identity_detail">

/** PAN-5100: what `GET /api/telemetry/client-config` returns (D-10..D-12). */
export interface TelemetryClientConfig {
  readonly effectiveEnabled: boolean
  readonly installId?: string
  readonly installKind?: TelemetryInstallKind
  readonly buildCommit?: string
  readonly operatorHash?: string
  readonly posthogKey?: string
  readonly posthogHost?: string
}

export type TelemetryQuotaPointsBucket = TelemetryPropertyValue<"quota_points_bucket">
export type TelemetryQuotaRemainingBucket = TelemetryPropertyValue<"quota_remaining_bucket">
export type TelemetryGitHubCaller = TelemetryPropertyValue<"github_caller">
export type TelemetryLinkMethod = TelemetryPropertyValue<"link_method">
export type TelemetryLinkSide = TelemetryPropertyValue<"link_side">
export type TelemetryLinkFailureReason = TelemetryPropertyValue<"link_failure_reason">
export type TelemetryChannelRoute = TelemetryPropertyValue<"channel_route">
export type TelemetryChannelErrorClass = TelemetryPropertyValue<"channel_error_class">
export type TelemetryRelayBytesBucket = TelemetryPropertyValue<"relay_bytes_bucket">
export type TelemetryInstallKind = TelemetryPropertyValue<"install_kind">
export type TelemetryMcpSurface = TelemetryPropertyValue<"mcp_surface">
export type TelemetryMcpProtocol = TelemetryPropertyValue<"mcp_protocol">
export type TelemetryMcpClient = TelemetryPropertyValue<"mcp_client">
export type TelemetryMcpAuth = TelemetryPropertyValue<"mcp_auth">
export type TelemetryMcpTool = TelemetryPropertyValue<"mcp_tool">

/** PAN-4264: GitHub quota points as a coarse bucket (raw counts are never sent). */
export function bucketQuotaPoints(points: number): TelemetryQuotaPointsBucket {
  if (!(points > 0)) return "0"
  if (points < 50) return "1-49"
  if (points < 200) return "50-199"
  if (points < 500) return "200-499"
  if (points < 1000) return "500-999"
  if (points < 2500) return "1000-2499"
  return "2500+"
}

/** PAN-4264: GitHub quota remaining as a coarse bucket; `unknown` without a sample. */
export function bucketQuotaRemaining(remaining: number | undefined): TelemetryQuotaRemainingBucket {
  if (remaining === undefined || !Number.isFinite(remaining)) return "unknown"
  if (remaining <= 0) return "0"
  if (remaining < 100) return "1-99"
  if (remaining < 500) return "100-499"
  if (remaining < 1000) return "500-999"
  if (remaining < 2500) return "1000-2499"
  return "2500+"
}

/** PAN-5016: relayed bytes as a coarse bucket (raw byte counts are never sent). */
export function bucketRelayBytes(bytes: number): TelemetryRelayBytesBucket {
  if (!(bytes >= 1_000_000)) return "under_1mb"
  if (bytes < 10_000_000) return "1mb-9mb"
  if (bytes < 100_000_000) return "10mb-99mb"
  if (bytes < 1_000_000_000) return "100mb-999mb"
  return "1gb+"
}

/** PAN-5100: the closed route template and area for a same-origin path (query and hash ignored). */
export function clientRouteOf(pathname: string): { route: TelemetryClientRoute; route_area: TelemetryClientRouteArea } {
  const clean = pathname.split(/[?#]/)[0] ?? pathname
  const segments = clean.split("/").filter((segment) => segment.length > 0)

  let bestTemplate: string | null = null
  let bestLiteralCount = -1
  for (const template of TELEMETRY_CLIENT_ROUTES) {
    if (template === "other") continue
    const templateSegments = template.split("/").filter((segment) => segment.length > 0)
    if (templateSegments.length !== segments.length) continue
    let literalCount = 0
    let matches = true
    for (let i = 0; i < templateSegments.length; i++) {
      const templateSegment = templateSegments[i]!
      const pathSegment = segments[i]!
      if (templateSegment.startsWith(":")) continue
      if (templateSegment !== pathSegment) {
        matches = false
        break
      }
      literalCount++
    }
    if (matches && literalCount > bestLiteralCount) {
      bestTemplate = template
      bestLiteralCount = literalCount
    }
  }

  const route = (bestTemplate ?? "other") as TelemetryClientRoute

  let route_area: TelemetryClientRouteArea = "other"
  if (segments[0] === "events") {
    route_area = "events"
  } else if (segments[0] === "api" && segments[1] !== undefined && (TELEMETRY_CLIENT_ROUTE_AREAS as readonly string[]).includes(segments[1])) {
    route_area = segments[1] as TelemetryClientRouteArea
  }

  return { route, route_area }
}

/** PAN-5100: an HTTP status (≥ 400) as a closed bucket. */
export function bucketRequestStatus(status: number): TelemetryRequestStatus {
  const exact = String(status)
  if ((TELEMETRY_PROPERTY_DOMAINS.request_status as readonly string[]).includes(exact)) {
    return exact as TelemetryRequestStatus
  }
  if (status >= 400 && status < 500) return "other_4xx"
  return "other_5xx"
}

/** PAN-5100: milliseconds to recover as a coarse bucket. */
export function bucketRecoveryMs(ms: number | null): TelemetryRecoveryBucket {
  if (ms === null) return "none"
  if (ms < 1_000) return "under_1s"
  if (ms < 5_000) return "1s-4s"
  if (ms < 15_000) return "5s-14s"
  if (ms < 60_000) return "15s-59s"
  return "60s+"
}

/** PAN-6156: an issue count as a coarse bucket (raw counts are never sent). */
export function bucketIssueCount(count: number): TelemetryPropertyValue<"issue_count_bucket"> {
  if (count === 0) return "0"
  if (count < 10) return "1-9"
  if (count < 100) return "10-99"
  if (count < 1_000) return "100-999"
  return "1000+"
}

/** PAN-6156: milliseconds a phone waited for data, as a coarse bucket. */
export function bucketLoadWaitMs(ms: number): TelemetryPropertyValue<"load_wait_bucket"> {
  if (ms < 1_000) return "under_1s"
  if (ms < 5_000) return "1s-4s"
  if (ms < 10_000) return "5s-9s"
  if (ms < 20_000) return "10s-19s"
  if (ms < 60_000) return "20s-59s"
  return "60s+"
}

export type TelemetryEventProperties = {
  readonly [Event in TelemetryEventName]: EventProperties<Event>
}

export type TelemetryPropertiesFor<Event extends TelemetryEventName> = TelemetryEventProperties[Event]
