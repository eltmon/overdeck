/**
 * PAN-7161: what was read of each transcript, and its messages by position (`conversation/transcript-index.ts`).
 * PAN-7670: `transcript_facts` has what "My questions" needs of a line, as JSON (`conversation/transcript-facts.ts`).
 * The rows can be rebuilt from the transcripts. Mirrors the init migration.
 */
export const TRANSCRIPT_INDEX_SCHEMA = [
  'CREATE TABLE IF NOT EXISTS `transcript_index` (`path` text PRIMARY KEY NOT NULL, `dev` integer NOT NULL, `ino` integer NOT NULL, `byte_offset` integer NOT NULL, `prefix_hash` text, `version` integer NOT NULL, `epoch` integer NOT NULL DEFAULT 0)',
  'ALTER TABLE `transcript_index` ADD COLUMN `epoch` integer NOT NULL DEFAULT 0',
  'CREATE TABLE IF NOT EXISTS `transcript_outline` (`path` text NOT NULL, `position` integer NOT NULL, `message_id` text NOT NULL, `at` text, `kind` text NOT NULL, `preview` text NOT NULL, PRIMARY KEY(`path`, `position`)) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS `transcript_facts` (`path` text NOT NULL, `position` integer NOT NULL, `message_id` text NOT NULL, `at` text, `kind` text NOT NULL, `facts` text NOT NULL, PRIMARY KEY(`path`, `position`)) WITHOUT ROWID',
] as const;
