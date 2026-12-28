/**
 * PAN-7710: a Flywheel tick message with the shape of the real one (tick 1199). Two bullets name one
 * id of the needs-you item each, and the paragraph that asks names none. The server test, the
 * component tests and `pan-7710-needs-you-answer.spec.ts` share it.
 */
export const LONG_TICK_ITEM = 'start the two fixes for deleting accounts and lost phones on overdeck.ai (PAN-9101, PAN-9102)';
/** The Markdown of the bullet that the rule before PAN-7710 chose. */
export const LONG_TICK_OLD_CONTEXT = '**Deleting an account** promises that everything is gone within 24 hours, but the code does not guarantee that ([PAN-9101](https://github.com/eltmon/overdeck/issues/9101)).';
/** The paragraph that asks. */
export const LONG_TICK_PASSAGE = "I'd like to have both fixed before strangers can install the apps. Neither has started. **Should I start them?**";
export const LONG_TICK_MESSAGE = [
  '**The council and "All projects" in the order books are merged** ([PR #9001](https://github.com/eltmon/overdeck/pull/9001)). You will have both after tonight\'s restart.',
  '', '**The help page is waiting for two details from you:**', '',
  '1. **Which name should it show?** The product name or the company name.',
  '2. **Which contact address?** I would recommend a shared mailbox.',
  '', '**While checking the texts, the agent found two real mistakes in overdeck.ai:**',
  `- ${LONG_TICK_OLD_CONTEXT}`,
  '- **A lost phone** stays stored with its name until the account is deleted ([PAN-9102](https://github.com/eltmon/overdeck/issues/9102)).',
  '', LONG_TICK_PASSAGE, '',
  `flywheel-tick: tick=1199 pick=none phase=watch in-flight=PAN-9001 needs-you=${LONG_TICK_ITEM}`,
].join('\n');
