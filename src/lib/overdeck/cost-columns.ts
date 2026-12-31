/** Columns of `cost_events` added after databases existed; run as schema top-ups by `infra.ts`. */
export const COST_EVENT_COLUMN_DDL: readonly string[] = [
  // PAN-4259: the effort a cost row's request ran at; NULL for legacy rows.
  'ALTER TABLE `cost_events` ADD COLUMN `effort` text',
  // PAN-6056: which account served a cost row's request; NULL for legacy rows.
  'ALTER TABLE `cost_events` ADD COLUMN `account_key` text',
  // PAN-7459: the part of cache_write written for 1 hour; NULL while the duration is unknown.
  'ALTER TABLE `cost_events` ADD COLUMN `cache_write_1h` integer',
  // PAN-7459: what the model received in the request's last step; NULL for subagents and advisor calls.
  'ALTER TABLE `cost_events` ADD COLUMN `context_tokens` integer',
  // PAN-8204: reported, estimated or unknown, for calls through a custom gateway; NULL for every other row.
  'ALTER TABLE `cost_events` ADD COLUMN `cost_basis` text',
];
