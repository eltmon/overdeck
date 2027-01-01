/** PAN-8315: the mark of a conversation that began in the simple view. infra.ts imports it, so it holds only DDL. */

/** Idempotent. 0 is also the value of every row from before the update: such a conversation came from outside. */
export const HOME_VIEW_TOP_UPS: readonly string[] = [
  'ALTER TABLE `conversations` ADD COLUMN `began_in_simple_view` integer NOT NULL DEFAULT 0',
];
