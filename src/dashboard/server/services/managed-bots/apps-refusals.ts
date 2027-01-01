/**
 * PAN-8197: why a step with an account of an app was refused, in words for the bot. The codes go into the records, so none of them
 * says anything about a mail, an event or a file.
 */
export const APP_REFUSALS = {
  'outside-limits': 'This is outside what the person who runs you chose for this account. list_bot_abilities and the tool itself show what you can reach. Only that person can choose more, on the Bots page.',
  'target-missing': 'Google has no such mail, event or file any more, or this account cannot open it.',
  'not-own-draft': 'You can send only a draft that you wrote with gmail_draft and that is still there.',
  'not-one-place': 'The text in `find` has to be in the document exactly once, within one paragraph. Read the document and take more of the words around it.',
  'too-large': 'This is more than one step can show to the person who decides. Split it.',
  'readers-unknown': 'Google does not say who can open this file, or it has more readers than one step can show. Overdeck changes only a file whose readers the person can see.',
  'part-not-shown': 'This draft has a part that the person who decides could not see. Write it again with gmail_draft.',
  'api-off': 'Google says that this API is not turned on for the sign-in of the person who runs you. They have to turn it on in their Google Cloud project.',
  'nothing-changed': 'This would change nothing, so nobody was asked.',
} as const satisfies Record<string, string>;
export type AppRefusalCode = keyof typeof APP_REFUSALS | 'invalid-arguments' | 'account-signed-out' | 'target-unreadable' | 'file-missing' | 'file-not-allowed';

export class AppRefusal extends Error {
  override readonly name = 'AppRefusal';
  constructor(readonly code: AppRefusalCode) {
    super(code);
  }
}
