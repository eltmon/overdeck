/**
 * Phone account-deletion copy (PRD PAN-5107 WI-1, PAN-5892).
 *
 * No imports: DELETE_STATEMENT is duplicated here from services/account/src/account-page/page.ts and
 * pinned equal by a parity test (tests/unit/services/account/phone-delete-copy.test.ts), because
 * services/account has no contracts dependency.
 */
export const DELETE_STATEMENT =
  'Deleting your account signs out every device at once. Then we cancel your plan and delete your connections, machines, phones, payment records, devices and account. This normally takes a moment, but takes longer if a step fails. A few records can stay, for example a record of the deletion for 30 days.';

export const DELETE_ON_WEB_HINT =
  'Opens your account page on overdeck.ai in the browser. Deleting your account finishes there.';
