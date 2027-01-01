/**
 * What a phone can do with a project or a conversation (PAN-7945): one list for each, which its page or
 * sheet shows. A new tool gets its row here and is then at most two taps away from both.
 *
 * An action only opens an address of the machine on screen; the screen behind it asks the machine, and
 * the machine decides. A conversation of a linked machine has no actions here, because its browser tabs,
 * its issue and its project belong to that machine.
 */
import { Clapperboard, Folder, Gauge, Globe, ListOrdered } from 'lucide-react';
import { phoneIssueSheetPath } from '@overdeck/contracts';

import type { Conversation } from '../CommandDeck/ConversationList';
import { conversationProjectRef, NO_PROJECT_KEY } from '../CommandDeck/projectsData';
import { mobileBrowserPath, mobileProjectPath, mobileTimelapsePath, navigateMobilePath } from './mobileNavigation';
import type { MobileProject } from './mobileProjects';
import { machineKeyOf, usePhoneCapabilities } from './phoneCapabilities';
import { PhoneLinkList, type PhoneLink } from './PhoneNavigation';

export type PhoneSubject = { readonly kind: 'project' | 'conversation'; readonly id: string };

/** One slot for each subject of each machine, so nothing of one is ever left on screen for another. */
export const phoneSlotKey = (machine: string, { kind, id }: PhoneSubject): string => JSON.stringify([machine, kind, id]);

const link = (label: string, icon: PhoneLink['icon'], path: string, detail?: string): PhoneLink => ({ label, icon, detail, onOpen: () => navigateMobilePath(path) });

export const usageLink = (): PhoneLink => link('Usage', Gauge, '/m?tab=usage', 'How much of your plans is used');
export const pipelineLink = (): PhoneLink => link('Pipeline and issues', ListOrdered, '/m/pipeline', 'All projects of this machine');
export const browserLink = (): PhoneLink => link('Browser', Globe, mobileBrowserPath(null), 'All tabs of this machine');
export const timelapseLink = (): PhoneLink => link('Codebase timelapse', Clapperboard, mobileTimelapsePath(null), 'Watch a project’s history');

export function projectActions(projectKey: string): PhoneLink[] {
  return [
    link('Codebase timelapse', Clapperboard, mobileTimelapsePath({ kind: 'project', projectKey }), 'The history of this project'),
    pipelineLink(),
    browserLink(),
    usageLink(),
  ];
}

/** `tabs`: how many browser tabs the conversation has. */
export function conversationActions(conversation: Conversation, projects: readonly MobileProject[], tabs = 0): PhoneLink[] {
  if (conversation.origin === 'linked') return [];
  const project = conversationProjectRef(conversation, projects);
  return [
    { ...link('Browser', Globe, mobileBrowserPath(null, { kind: 'conversation', name: conversation.name }), 'The tabs of this chat'), count: tabs > 0 ? tabs : undefined },
    ...(conversation.issueId ? [link(conversation.issueId, ListOrdered, phoneIssueSheetPath(conversation.issueId), 'The issue of this chat')] : []),
    ...(project.key === NO_PROJECT_KEY ? [] : [link(project.label, Folder, mobileProjectPath(project.key), 'The project of this chat')]),
    usageLink(),
  ];
}

/** The rows of a project's page. */
export function ProjectActionSlot({ projectKey }: { projectKey: string }) {
  const machine = machineKeyOf(usePhoneCapabilities());
  return <PhoneLinkList key={phoneSlotKey(machine, { kind: 'project', id: projectKey })} label="Project tools" links={projectActions(projectKey)} />;
}
