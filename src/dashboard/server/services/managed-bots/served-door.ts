/**
 * The chats of a managed bot for a caller from outside (PAN-8206). It adds no rule: the caller comes in as an ingress of
 * its own (`authority-admission.ts`), and the grant behind its credential decides, as it does for a teammate.
 */
import type { ServedCallerRecord } from '../../../../lib/fleet/serve-publish.js';
import type { ServedDoor } from '../../../../lib/fleet/serve-receive.js';
import type { ManagedBotAdmission } from './authority-admission.js';
import { bindingManagedBotChats, defaultManagedBotChatsDeps, type ManagedBotChatsDeps } from './chats-binding.js';
import type { ManagedBotChatResume } from './chats-resume.js';

export function servedManagedBotDoor(
  admission: Pick<ManagedBotAdmission, 'identify' | 'rightsAt'>, resume: Pick<ManagedBotChatResume, 'act' | 'wake'>, deps: ManagedBotChatsDeps = defaultManagedBotChatsDeps(resume.wake),
): ServedDoor {
  const as = (caller: ServedCallerRecord): Pick<ManagedBotAdmission, 'identify' | 'rightsAt'> => ({ identify: () => admission.identify({ via: 'a2a', caller }), rightsAt: admission.rightsAt });
  return {
    open: (caller, body) => bindingManagedBotChats(as(caller), deps).open(null, caller.botId, body),
    send: (caller, chatId, body) => bindingManagedBotChats(as(caller), deps).send(null, chatId, body),
    act: (caller, chatId, body) => resume.act(null, chatId, body, as(caller)),
  };
}
