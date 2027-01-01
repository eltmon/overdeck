CREATE TABLE `agents` (
	`id` text PRIMARY KEY NOT NULL,
	`issue_id` text NOT NULL,
	`role` text NOT NULL,
	`status` text NOT NULL,
	`workspace` text NOT NULL,
	`workspace_id` text,
	`session_id` text,
	`harness` text NOT NULL,
	`model` text NOT NULL,
	`branch` text,
	`host_override` text,
	`delivery_method` text,
	`started_at` integer,
	`last_resume_at` integer,
	`stopped_by_user` integer,
	`stopped_by_pause` integer,
	`kickoff_delivered` integer,
	`paused` integer,
	`paused_reason` text,
	`yielded_by_scheduler` integer,
	`yielded_at` integer,
	`last_yield_resume_at` integer,
	`troubled` integer,
	`channels_enabled` integer,
	`consecutive_failures` integer DEFAULT 0,
	`first_failure_in_run_at` integer,
	`last_failure_next_retry_at` integer,
	`stopped_at` integer,
	`paused_at` integer,
	`troubled_at` integer,
	`last_activity` integer,
	`last_failure_reason` text,
	`phase` text,
	`role_run_head` text,
	`flywheel_run_id` text,
	`started_by` text,
	`cost_so_far` real,
	`review_sub_role` text,
	`review_run_id` text,
	`review_synthesis_agent_id` text,
	`review_output_path` text,
	`review_deadline_at` integer,
	`review_monitor_signaled` text,
	`review_retry_attempt` integer,
	`review_context_manifest_path` text,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`issue_id`) REFERENCES `issues`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `agents_issue_idx` ON `agents` (`issue_id`);--> statement-breakpoint
CREATE TABLE `app_settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text,
	`updated_at` integer
);
--> statement-breakpoint
CREATE TABLE `conversation_files` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`conversation_id` text NOT NULL,
	`harness` text NOT NULL,
	`locator` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `conv_files_conv_idx` ON `conversation_files` (`conversation_id`);--> statement-breakpoint
CREATE INDEX `conv_files_locator_idx` ON `conversation_files` (`locator`);--> statement-breakpoint
CREATE TABLE `conversation_pull_requests` (
	`conversation_id` text NOT NULL,
	`host` text NOT NULL,
	`repository` text NOT NULL,
	`number` integer NOT NULL,
	`url` text NOT NULL,
	`source` text NOT NULL,
	`linked_at` integer NOT NULL,
	`dismissed_at` integer,
	`snapshot_json` text,
	PRIMARY KEY(`conversation_id`, `host`, `repository`, `number`),
	FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_conversation_pull_requests_key` ON `conversation_pull_requests` (`host`, `repository`, `number`);--> statement-breakpoint
CREATE TABLE `transcript_index` (
	`path` text PRIMARY KEY NOT NULL,
	`dev` integer NOT NULL,
	`ino` integer NOT NULL,
	`byte_offset` integer NOT NULL,
	`prefix_hash` text,
	`version` integer NOT NULL,
	`epoch` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE `transcript_outline` (
	`path` text NOT NULL,
	`position` integer NOT NULL,
	`message_id` text NOT NULL,
	`at` text,
	`kind` text NOT NULL,
	`preview` text NOT NULL,
	PRIMARY KEY(`path`, `position`)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE TABLE `transcript_facts` (
	`path` text NOT NULL,
	`position` integer NOT NULL,
	`message_id` text NOT NULL,
	`at` text,
	`kind` text NOT NULL,
	`facts` text NOT NULL,
	PRIMARY KEY(`path`, `position`)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE TABLE `conversation_bookmarks` (
	`conversation_id` text NOT NULL,
	`message_id` text NOT NULL,
	`label` text NOT NULL,
	`message_created_at` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`conversation_id`, `message_id`),
	FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `conversation_seen_answers` (
	`conversation_id` text NOT NULL,
	`message_id` text NOT NULL,
	`seen_at` integer NOT NULL,
	PRIMARY KEY(`conversation_id`, `message_id`),
	FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `conversation_done_questions` (
	`conversation_id` text NOT NULL,
	`message_id` text NOT NULL,
	`done_at` integer NOT NULL,
	PRIMARY KEY(`conversation_id`, `message_id`),
	FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `message_origins` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`session` text NOT NULL,
	`preview` text NOT NULL,
	`origin` text NOT NULL,
	`sender` text,
	`sender_name` text,
	`sent_at` integer NOT NULL,
	`message_id` text
);
--> statement-breakpoint
CREATE INDEX `idx_message_origins_preview` ON `message_origins` (`session`, `preview`, `sent_at`);--> statement-breakpoint
CREATE INDEX `idx_message_origins_message` ON `message_origins` (`message_id`);--> statement-breakpoint
CREATE TABLE `conversation_scheduled_messages` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`conversation_id` text NOT NULL,
	`text` text NOT NULL,
	`status` text NOT NULL,
	`not_before` integer NOT NULL,
	`reset_source` text,
	`limit_window` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`last_error` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`sent_at` integer,
	`delivered_at` integer,
	`client_message_id` text,
	FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_conversation_scheduled_messages_status` ON `conversation_scheduled_messages` (`status`, `not_before`);--> statement-breakpoint
CREATE TABLE `conversation_schedules` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`conversation_id` text NOT NULL,
	`prompt` text NOT NULL,
	`cron` text NOT NULL,
	`time_zone` text NOT NULL,
	`enabled` integer NOT NULL DEFAULT 1,
	`next_run_at` integer,
	`last_run_at` integer,
	`last_run_status` text,
	`last_run_error` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_conversation_schedules_due` ON `conversation_schedules` (`enabled`, `next_run_at`);--> statement-breakpoint
CREATE INDEX `idx_conversation_schedules_conversation` ON `conversation_schedules` (`conversation_id`);--> statement-breakpoint
CREATE TABLE `epic_items` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`epic_key` text NOT NULL,
	`kind` text NOT NULL,
	`subject` text NOT NULL,
	`target` text NOT NULL DEFAULT '',
	`until` text,
	`confirmed_at` integer,
	`merge_commit` text,
	`snapshot_json` text,
	`created_at` integer NOT NULL,
	UNIQUE (`epic_key`, `kind`, `subject`, `target`)
);
--> statement-breakpoint
CREATE INDEX `idx_epic_items_pair` ON `epic_items` (`kind`, `subject`, `target`);--> statement-breakpoint
CREATE TABLE `conversations` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`cwd` text NOT NULL,
	`issue_id` text,
	`harness` text,
	`model` text,
	`effort` text,
	`title` text,
	`title_source` text,
	`created_at` integer NOT NULL,
	`archived_at` integer,
	`handoff_doc_path` text,
	`handoff_target_conv_id` text,
	`cleared_to_conv_id` text,
	`tmux_session` text,
	`status` text NOT NULL DEFAULT 'active',
	`ended_at` integer,
	`last_attached_at` integer,
	`session_file` text,
	`total_cost` real DEFAULT 0,
	`total_tokens` integer DEFAULT 0,
	`fork_status` text,
	`fork_error` text,
	`fork_retry_count` integer NOT NULL DEFAULT 0,
	`fork_request` text,
	`fork_fallback_reason` text,
	`delivery_method` text,
	`spawn_error` text,
	`workspace_id` text,
	`project_key` text,
	`bare_context` integer NOT NULL DEFAULT 0,
	`skip_claude_md` integer NOT NULL DEFAULT 0,
	`skill_overrides` text,
	`held_kickoff` text,
	`awaiting_start` text,
	`parent_conversation_id` text,
	`original_parent_conversation_id` text,
	`original_parent_label` text,
	`gauntlet_run` text,
	`lane_key` text,
	`lane_role` text,
	`critic_of_conversation_id` text,
	`origin` text NOT NULL DEFAULT 'local',
	`vault_owner_label` text,
	`environment_id` text,
	`released_to` text,
	`pulled_from` text,
	`settled_at` integer,
	`settle_reason` text,
	`snoozed_until` integer,
	`auto_settle_override` text,
	`idle_reset_at` integer,
	`started_by_environment_id` text,
	`stopped_on_purpose_at` integer,
	`started_by` text,
	`started_by_conversation_id` text,
	`read_at` integer,
	`marked_unread` integer NOT NULL DEFAULT 0,
	`began_in_simple_view` integer NOT NULL DEFAULT 0,
	`content_deleted_at` integer,
	FOREIGN KEY (`handoff_target_conv_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`cleared_to_conv_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`parent_conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`critic_of_conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `conversations_name_unique` ON `conversations` (`name`);--> statement-breakpoint
CREATE INDEX `conversations_issue_idx` ON `conversations` (`issue_id`);--> statement-breakpoint
CREATE INDEX `conversations_parent_idx` ON `conversations` (`parent_conversation_id`);--> statement-breakpoint
CREATE INDEX `conversations_gauntlet_run_idx` ON `conversations` (`gauntlet_run`);--> statement-breakpoint
CREATE INDEX `conversations_critic_of_idx` ON `conversations` (`critic_of_conversation_id`);--> statement-breakpoint
CREATE INDEX `conversations_tmux_session_idx` ON `conversations` (`tmux_session`) WHERE `tmux_session` IS NOT NULL;--> statement-breakpoint
CREATE TABLE `cost_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`ts` integer NOT NULL,
	`issue_id` text,
	`agent_id` text,
	`session_id` text,
	`session_type` text,
	`provider` text,
	`model` text,
	`input` integer,
	`output` integer,
	`cache_read` integer,
	`cache_write` integer,
	`cost` real,
	`request_id` text,
	`source_file` text,
	`effort` text,
	`account_key` text,
	`cache_write_1h` integer,
	`context_tokens` integer,
	`cost_basis` text
);
--> statement-breakpoint
CREATE INDEX `cost_issue_idx` ON `cost_events` (`issue_id`);--> statement-breakpoint
CREATE INDEX `cost_ts_idx` ON `cost_events` (`ts`);--> statement-breakpoint
CREATE INDEX `cost_session_id_idx` ON `cost_events` (`session_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `cost_request_id_idx` ON `cost_events` (`request_id`) WHERE request_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX `idx_cost_agent_id` ON `cost_events` (`agent_id`,`ts`);--> statement-breakpoint
CREATE INDEX `idx_cost_issue_upper` ON `cost_events` (UPPER(`issue_id`));--> statement-breakpoint
CREATE TABLE `events` (
	`sequence` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`type` text NOT NULL,
	`timestamp` integer NOT NULL,
	`payload` text
);
--> statement-breakpoint
CREATE INDEX `events_type_ts_idx` ON `events` (`type`,`timestamp`);--> statement-breakpoint
CREATE INDEX `events_timestamp_idx` ON `events` (`timestamp`);--> statement-breakpoint
CREATE INDEX `events_type_seq_idx` ON `events` (`type`,`sequence`);--> statement-breakpoint
CREATE TABLE `favorites` (
	`type` text NOT NULL,
	`item_id` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`type`, `item_id`)
);
--> statement-breakpoint
CREATE TABLE `health_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`agent_id` text,
	`timestamp` integer NOT NULL,
	`state` text NOT NULL,
	`source` text,
	`metadata` text
);
--> statement-breakpoint
CREATE INDEX `health_agent_ts_idx` ON `health_events` (`agent_id`,`timestamp`);--> statement-breakpoint
CREATE TABLE `issue_policy` (
	`issue_id` text PRIMARY KEY NOT NULL,
	`deacon_ignored` integer,
	`deacon_ignored_reason` text,
	`auto_merge` integer,
	`updated_at` integer,
	FOREIGN KEY (`issue_id`) REFERENCES `issues`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `issues` (
	`id` text PRIMARY KEY NOT NULL,
	`stage` text NOT NULL,
	`review_outcome` text,
	`test_outcome` text,
	`verification_outcome` text,
	`verdict_commit` text,
	`blockers` text,
	`plan_ref` text,
	`pr_url` text,
	`pr_number` integer,
	`pr_head_sha` text,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `issues_stage_idx` ON `issues` (`stage`);--> statement-breakpoint
CREATE TABLE `linked_conversations` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`environment_id` text NOT NULL,
	`name` text NOT NULL,
	`row_json` text NOT NULL,
	`native_session_id` text,
	`cached_at` text NOT NULL,
	`list_hash` text NOT NULL,
	UNIQUE(`environment_id`, `name`)
);
--> statement-breakpoint
CREATE INDEX `linked_conversations_session_idx` ON `linked_conversations` (`native_session_id`);--> statement-breakpoint
CREATE TABLE `merge_queue` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`project_key` text NOT NULL,
	`issue_id` text NOT NULL,
	`position` integer NOT NULL,
	`status` text DEFAULT 'queued' NOT NULL,
	`queued_at` integer NOT NULL,
	`started_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `merge_queue_issue_id_unique` ON `merge_queue` (`issue_id`);--> statement-breakpoint
CREATE INDEX `merge_queue_project_idx` ON `merge_queue` (`project_key`,`position`);--> statement-breakpoint
CREATE TABLE `merge_set_repos` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`issue_id` text NOT NULL,
	`repo_key` text NOT NULL,
	`repo_path` text NOT NULL,
	`forge` text NOT NULL,
	`source_branch` text NOT NULL,
	`target_branch` text NOT NULL,
	`artifact_url` text,
	`artifact_id` text,
	`review_status` text DEFAULT 'pending' NOT NULL,
	`test_status` text DEFAULT 'pending' NOT NULL,
	`rebase_status` text DEFAULT 'pending' NOT NULL,
	`verification_status` text DEFAULT 'pending' NOT NULL,
	`merge_status` text DEFAULT 'pending' NOT NULL,
	`merge_order` integer DEFAULT 0 NOT NULL,
	`required` integer DEFAULT true NOT NULL,
	FOREIGN KEY (`issue_id`) REFERENCES `merge_sets`(`issue_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `merge_set_repos_issue_idx` ON `merge_set_repos` (`issue_id`);--> statement-breakpoint
CREATE TABLE `merge_sets` (
	`issue_id` text PRIMARY KEY NOT NULL,
	`project_key` text NOT NULL,
	`project_path` text NOT NULL,
	`workspace_type` text NOT NULL,
	`status` text DEFAULT 'draft' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `merge_sets_project_idx` ON `merge_sets` (`project_key`,`updated_at`);--> statement-breakpoint
CREATE TABLE `release_sets` (
	`issue_id` text PRIMARY KEY NOT NULL,
	`project_key` text NOT NULL,
	`project_path` text NOT NULL,
	`workspace_type` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `release_sets_project_idx` ON `release_sets` (`project_key`,`updated_at`);--> statement-breakpoint
CREATE TABLE `release_set_components` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`issue_id` text NOT NULL,
	`component_key` text NOT NULL,
	`provider` text,
	`trigger` text NOT NULL,
	`release_order` integer DEFAULT 0 NOT NULL,
	`required` integer DEFAULT true NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`health_status` text,
	`version_status` text,
	`smoke_status` text,
	`rollback_status` text,
	`notes` text,
	FOREIGN KEY (`issue_id`) REFERENCES `release_sets`(`issue_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `release_set_components_issue_component_idx` ON `release_set_components` (`issue_id`,`component_key`);--> statement-breakpoint
CREATE INDEX `release_set_components_issue_order_idx` ON `release_set_components` (`issue_id`,`release_order`,`component_key`);--> statement-breakpoint
CREATE TABLE `pending_auto_merges` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`issue_id` text NOT NULL,
	`pr_url` text NOT NULL,
	`project_key` text NOT NULL,
	`forge` text DEFAULT 'github' NOT NULL,
	`status` text NOT NULL,
	`scheduled_merge_at` integer NOT NULL,
	`scheduled_at` integer NOT NULL,
	`merged_at` integer,
	`failure_reason` text,
	`cancelled_at` integer,
	`cancelled_by` text
);
--> statement-breakpoint
CREATE INDEX `pending_auto_merges_issue_idx` ON `pending_auto_merges` (`issue_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `pending_auto_merges_active_issue_idx` ON `pending_auto_merges` (`issue_id`) WHERE status IN ('pending','merging');--> statement-breakpoint
CREATE TABLE `review_run_agents` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`run_id` text NOT NULL,
	`agent_id` text,
	`sub_role` text,
	`output_path` text,
	`deadline_at` integer,
	`monitor_signaled` text,
	`retry_attempt` integer,
	FOREIGN KEY (`run_id`) REFERENCES `review_runs`(`run_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `review_run_agents_run_idx` ON `review_run_agents` (`run_id`);--> statement-breakpoint
CREATE TABLE `review_runs` (
	`run_id` text PRIMARY KEY NOT NULL,
	`issue_id` text NOT NULL,
	`review_synthesis_agent_id` text,
	`verification_cycle_count` integer DEFAULT 0,
	`auto_requeue_count` integer DEFAULT 0,
	`merge_retry_count` integer DEFAULT 0,
	`test_retry_count` integer DEFAULT 0,
	`review_retry_count` integer DEFAULT 0,
	`stuck` integer DEFAULT false NOT NULL,
	`stuck_reason` text,
	`review_spawned_at` integer,
	`conflict_resolution_dispatched_at` integer,
	`recovery_started_at` integer,
	FOREIGN KEY (`issue_id`) REFERENCES `issues`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `review_runs_issue_idx` ON `review_runs` (`issue_id`);--> statement-breakpoint
CREATE TABLE `review_status` (
	`issue_id` text PRIMARY KEY NOT NULL,
	`review_status` text DEFAULT 'pending' NOT NULL,
	`test_status` text DEFAULT 'pending' NOT NULL,
	`uat_status` text,
	`merge_status` text,
	`inspect_status` text,
	`inspect_notes` text,
	`inspect_started_at` integer,
	`inspect_bead_id` text,
	`inspect_owner_session` text,
	`verification_status` text,
	`verification_notes` text,
	`verification_cycle_count` integer DEFAULT 0,
	`verification_max_cycles` integer,
	`review_notes` text,
	`test_notes` text,
	`uat_notes` text,
	`merge_notes` text,
	`release_status` text,
	`release_notes` text,
	`updated_at` integer NOT NULL,
	`ready_for_merge` integer DEFAULT 0 NOT NULL,
	`auto_requeue_count` integer DEFAULT 0,
	`merge_retry_count` integer DEFAULT 0,
	`pr_url` text,
	`pr_head_sha` text,
	`pr_number` integer,
	`stuck` integer DEFAULT 0 NOT NULL,
	`stuck_reason` text,
	`stuck_at` integer,
	`stuck_details` text,
	`reviewed_at_commit` text,
	`review_spawned_at` integer,
	`conflict_resolution_dispatched_at` integer,
	`test_retry_count` integer DEFAULT 0,
	`review_retry_count` integer DEFAULT 0,
	`recovery_started_at` integer,
	`deacon_ignored` integer DEFAULT 0 NOT NULL,
	`deacon_ignored_at` integer,
	`deacon_ignored_reason` text,
	`blocker_reasons` text,
	`last_verified_commit` text,
	`merge_step` text,
	`auto_merge` integer,
	`strike_ready_head` text,
	`strike_ready_at` integer,
	`strike_landing_state` text,
	`strike_recovery_count` integer DEFAULT 0,
	`strike_transport_retry_count` integer,
	`strike_next_attempt_at` integer,
	`strike_landing_attempts` text,
	`review_cycle_history` text,
	`retired_at` integer,
	`conflicts_since` text,
	`review_stale_since` text
);
--> statement-breakpoint
CREATE INDEX `review_status_updated_idx` ON `review_status` (`updated_at`);--> statement-breakpoint
CREATE TABLE `status_history` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`issue_id` text NOT NULL,
	`type` text NOT NULL,
	`status` text NOT NULL,
	`timestamp` integer NOT NULL,
	`notes` text,
	FOREIGN KEY (`issue_id`) REFERENCES `issues`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `status_history_issue_idx` ON `status_history` (`issue_id`,`timestamp`);--> statement-breakpoint
CREATE UNIQUE INDEX `status_history_unique_idx` ON `status_history` (`issue_id`,`type`,`status`,`timestamp`);--> statement-breakpoint
CREATE TABLE `transcript_checkpoints` (
	`session_id` text PRIMARY KEY NOT NULL,
	`transcript_path` text NOT NULL,
	`last_offset` integer DEFAULT 0 NOT NULL,
	`claim_owner` text,
	`claim_from` integer,
	`claim_to` integer,
	`claim_expires_at` integer,
	`mid_turn_count_in_current_turn` integer DEFAULT 0,
	`last_mid_turn_at` integer,
	`project_id` text,
	`workspace_id` text,
	`issue_id` text,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `transcripts` (
	`backing_file_path` text PRIMARY KEY NOT NULL,
	`session_id` text,
	`harness` text,
	`workspace_path` text,
	`message_count` integer,
	`models` text,
	`token_input` integer,
	`token_output` integer,
	`first_ts` integer,
	`last_ts` integer,
	`pan_issue_id` text,
	`pan_agent_id` text,
	`file_mtime` integer,
	`scanned_at` integer
);
--> statement-breakpoint
CREATE TABLE `uat_generation_members` (
	`uat_name` text NOT NULL,
	`issue_id` text NOT NULL,
	`role` text DEFAULT 'member' NOT NULL,
	`title` text,
	`branch` text,
	`head_sha` text,
	`merge_order` integer,
	`pr` integer,
	`pr_url` text,
	`reason` text,
	PRIMARY KEY(`uat_name`, `issue_id`),
	FOREIGN KEY (`uat_name`) REFERENCES `uat_generations`(`name`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `uat_generation_resolutions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`uat_name` text NOT NULL,
	`issue_ids` text NOT NULL,
	`files` text NOT NULL,
	`commit_sha` text NOT NULL,
	`kind` text,
	`note` text,
	FOREIGN KEY (`uat_name`) REFERENCES `uat_generations`(`name`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `uat_resolutions_uat_idx` ON `uat_generation_resolutions` (`uat_name`);--> statement-breakpoint
CREATE TABLE `uat_generations` (
	`name` text PRIMARY KEY NOT NULL,
	`worktree_path` text NOT NULL,
	`project_root` text NOT NULL,
	`base_sha` text NOT NULL,
	`status` text DEFAULT 'assembling' NOT NULL,
	`stack_started_at` integer,
	`cleaned_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `uat_status_idx` ON `uat_generations` (`status`);--> statement-breakpoint
CREATE INDEX `uat_generations_uncleaned_terminal_idx` ON `uat_generations` (`project_root`,`status`) WHERE `cleaned_at` IS NULL;--> statement-breakpoint
CREATE TABLE `uat_generation_repos` (
	`uat_name` text NOT NULL,
	`repo_key` text NOT NULL,
	`repo_path` text NOT NULL,
	`branch` text NOT NULL,
	`base_sha` text NOT NULL,
	`target_branch` text DEFAULT 'main' NOT NULL,
	`worktree_path` text NOT NULL,
	`merge_order` integer DEFAULT 0 NOT NULL,
	`promoted_at` integer,
	`merge_sha` text,
	PRIMARY KEY(`uat_name`, `repo_key`),
	FOREIGN KEY (`uat_name`) REFERENCES `uat_generations`(`name`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `uat_generation_repos_uat_order_idx` ON `uat_generation_repos` (`uat_name`,`merge_order`);--> statement-breakpoint
CREATE TABLE `uat_generation_member_repos` (
	`uat_name` text NOT NULL,
	`issue_id` text NOT NULL,
	`repo_key` text NOT NULL,
	`branch` text NOT NULL,
	`head_sha` text NOT NULL,
	`merge_order_in_repo` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`uat_name`, `issue_id`, `repo_key`),
	FOREIGN KEY (`uat_name`) REFERENCES `uat_generations`(`name`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `uat_generation_member_repos_uat_idx` ON `uat_generation_member_repos` (`uat_name`,`issue_id`);--> statement-breakpoint
CREATE TABLE `discovered_sessions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`jsonl_path` text NOT NULL UNIQUE,
	`harness` text,
	`session_id` text,
	`workspace_path` text,
	`workspace_hash` text,
	`message_count` integer NOT NULL DEFAULT 0,
	`first_ts` integer,
	`last_ts` integer,
	`models_used` text,
	`primary_model` text,
	`token_input` integer NOT NULL DEFAULT 0,
	`token_output` integer NOT NULL DEFAULT 0,
	`estimated_cost` real NOT NULL DEFAULT 0,
	`tools_used` text,
	`files_touched` text,
	`tags` text,
	`summary` text,
	`summary_detailed` text,
	`enrichment_level` integer NOT NULL DEFAULT 0,
	`enrichment_model` text,
	`enriched_at` integer,
	`enrichment_failed` integer NOT NULL DEFAULT 0,
	`overdeck_managed` integer NOT NULL DEFAULT 0,
	`pan_issue_id` text,
	`pan_agent_id` text,
	`file_size` integer,
	`file_mtime` integer,
	`scanned_at` integer NOT NULL
);--> statement-breakpoint
CREATE INDEX `idx_discovered_workspace` ON `discovered_sessions` (`workspace_path`);--> statement-breakpoint
CREATE INDEX `idx_discovered_last_ts` ON `discovered_sessions` (`last_ts`);--> statement-breakpoint
CREATE INDEX `idx_discovered_enrichment` ON `discovered_sessions` (`enrichment_level`,`enriched_at`);--> statement-breakpoint
CREATE INDEX `idx_discovered_managed` ON `discovered_sessions` (`overdeck_managed`,`pan_issue_id`);--> statement-breakpoint
CREATE INDEX `idx_discovered_model` ON `discovered_sessions` (`primary_model`);--> statement-breakpoint
CREATE INDEX `idx_discovered_session_id` ON `discovered_sessions` (`session_id`) WHERE session_id IS NOT NULL;--> statement-breakpoint
CREATE TABLE `discovered_session_tags` (
	`session_id` integer NOT NULL REFERENCES `discovered_sessions`(`id`) ON DELETE CASCADE,
	`tag` text NOT NULL,
	PRIMARY KEY (`session_id`, `tag`)
);--> statement-breakpoint
CREATE INDEX `idx_discovered_session_tags_tag` ON `discovered_session_tags` (`tag`,`session_id`);--> statement-breakpoint
CREATE TABLE `discovered_session_tools` (
	`session_id` integer NOT NULL REFERENCES `discovered_sessions`(`id`) ON DELETE CASCADE,
	`tool` text NOT NULL,
	PRIMARY KEY (`session_id`, `tool`)
);--> statement-breakpoint
CREATE INDEX `idx_discovered_session_tools_tool` ON `discovered_session_tools` (`tool`,`session_id`);--> statement-breakpoint
CREATE TABLE `discovered_session_files` (
	`session_id` integer NOT NULL REFERENCES `discovered_sessions`(`id`) ON DELETE CASCADE,
	`file_path` text NOT NULL,
	PRIMARY KEY (`session_id`, `file_path`)
);--> statement-breakpoint
CREATE INDEX `idx_discovered_session_files_file_path` ON `discovered_session_files` (`file_path`,`session_id`);--> statement-breakpoint
CREATE TABLE `session_embeddings` (
	`session_id` integer NOT NULL REFERENCES `discovered_sessions`(`id`) ON DELETE CASCADE,
	`model` text NOT NULL,
	`dim` integer NOT NULL,
	`embedding` blob NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY (`session_id`, `model`)
);--> statement-breakpoint
CREATE TABLE `git_operations` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`operation` text NOT NULL,
	`branch` text,
	`issue_id` text,
	`before_sha` text,
	`after_sha` text,
	`remote_sha` text,
	`status` text NOT NULL,
	`error` text,
	`ts` integer NOT NULL
);--> statement-breakpoint
CREATE INDEX `idx_git_ops_ts` ON `git_operations` (`ts`);--> statement-breakpoint
CREATE INDEX `idx_git_ops_issue` ON `git_operations` (`issue_id`,`ts`);--> statement-breakpoint
CREATE TABLE `flywheel_substrate_bugs` (
	`issue_id` text PRIMARY KEY NOT NULL,
	`filed_at` integer NOT NULL,
	`run_id` text,
	`filed_by` text NOT NULL,
	`discovered_in_issue_id` text,
	`severity` text NOT NULL DEFAULT 'P2',
	`affected_criteria` text,
	`status` text NOT NULL DEFAULT 'open',
	`fix_merged_at` integer,
	`fix_commit_sha` text,
	`updated_at` integer NOT NULL
);--> statement-breakpoint
CREATE INDEX `idx_fsb_filed_at` ON `flywheel_substrate_bugs` (`filed_at`);--> statement-breakpoint
CREATE INDEX `idx_fsb_status` ON `flywheel_substrate_bugs` (`status`);--> statement-breakpoint
CREATE TABLE `event_idempotency` (
	`key` text PRIMARY KEY NOT NULL,
	`sequence` integer NOT NULL,
	`created_at` integer NOT NULL
);--> statement-breakpoint
CREATE INDEX `event_idempotency_created_at_idx` ON `event_idempotency` (`created_at`);--> statement-breakpoint
CREATE TABLE `projects` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`primary_path` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_accessed_at` integer NOT NULL,
	`is_system` integer DEFAULT 0 NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX `projects_primary_path_idx` ON `projects` (`primary_path`);--> statement-breakpoint
CREATE TABLE `workspaces` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`kind` text NOT NULL,
	`origin` text,
	`name` text NOT NULL,
	`path` text NOT NULL,
	`branch_name` text,
	`parent_branch` text,
	`parent_branch_guessed` integer DEFAULT 0 NOT NULL,
	`is_git_repository` integer DEFAULT 1 NOT NULL,
	`issue_id` text,
	`layout_config` text,
	`run_command` text,
	`is_favorite` integer DEFAULT 0,
	`is_archived` integer DEFAULT 0,
	`title` text,
	`created_by` text,
	`created_at` integer NOT NULL,
	`last_accessed_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	CHECK (`kind` IN ('main','issue','scratch'))
);--> statement-breakpoint
CREATE INDEX `idx_workspace_project` ON `workspaces` (`project_id`);--> statement-breakpoint
CREATE INDEX `idx_workspace_kind` ON `workspaces` (`kind`);--> statement-breakpoint
CREATE INDEX `idx_workspace_last_accessed` ON `workspaces` (`last_accessed_at`);--> statement-breakpoint
CREATE INDEX `idx_workspace_issue_active` ON `workspaces` (`issue_id`) WHERE `kind` = 'issue' AND `is_archived` = 0;--> statement-breakpoint
CREATE TABLE `project_targets` (
	`project_id` text NOT NULL,
	`path` text NOT NULL,
	`is_primary` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`last_used_at` integer NOT NULL,
	PRIMARY KEY(`project_id`, `path`),
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);--> statement-breakpoint
CREATE UNIQUE INDEX `idx_project_targets_one_primary` ON `project_targets` (`project_id`) WHERE `is_primary` = 1;--> statement-breakpoint
CREATE TABLE `pinned_docs` (
	`id` text PRIMARY KEY NOT NULL,
	`scope` text NOT NULL,
	`scope_id` text NOT NULL,
	`doc_path` text NOT NULL,
	`created_at` integer NOT NULL,
	CHECK (`scope` IN ('workspace','project')),
	UNIQUE(`scope`, `scope_id`, `doc_path`)
);--> statement-breakpoint
CREATE INDEX `idx_pinned_docs_scope` ON `pinned_docs` (`scope`, `scope_id`);--> statement-breakpoint

CREATE INDEX IF NOT EXISTS `conversations_original_parent_idx` ON `conversations` (`original_parent_conversation_id`);
