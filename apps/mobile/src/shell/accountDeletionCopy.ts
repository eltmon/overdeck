/**
 * Phone account-deletion copy (PRD PAN-5107 WI-1, PAN-5892).
 *
 * No imports: DELETE_STATEMENT is duplicated here from services/account/src/account-page/page.ts and
 * pinned equal by a parity test (tests/unit/services/account/phone-delete-copy.test.ts), because
 * services/account has no contracts dependency.
 */
export const DELETE_STATEMENT =
  'Deleting your account signs out every device, removes your machines from the directory and deletes all of your hosted data within 24 hours.';

export const DELETE_ON_WEB_HINT =
  'Opens your account page on overdeck.ai in the browser. Deleting your account finishes there.';
