/**
 * What a phone can do with a project or a conversation (PAN-7945): one list for each, which its page or
 * sheet shows. A new tool gets its row here and is then at most two taps away from both.
 *
 * An action only opens an address of the machine on screen; the screen behind it asks the machine, and
 * the machine decides. A conversation of a linked machine has no actions here, because its browser tabs,
 * its issue and its project belong to that machine.
 */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Clapperboard, Folder, Gauge, Globe, LayoutGrid, ListOrdered } from 'lucide-react';
import { phoneIssueSheetPath } from '@overdeck/contracts';

import type { Conversation } from '../CommandDeck/ConversationList';
import { conversationProjectRef, NO_PROJECT_KEY } from '../CommandDeck/projectsData';
import { mobileBrowserPath, mobileProjectPath, mobileTimelapsePath, navigateMobilePath } from './mobileNavigation';
import { fetchMobileProjects, MOBILE_PROJECTS_QUERY_KEY, type MobileProject } from './mobileProjects';
import { machineKeyOf, usePhoneCapabilities } from './phoneCapabilities';
import { PhoneLinkList, type PhoneLink } from './PhoneNavigation';
import { PhoneSheet } from './PhonePrimitives';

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

export function conversationActions(conversation: Conversation, projects: readonly MobileProject[]): PhoneLink[] {
  if (conversation.origin === 'linked') return [];
  const project = conversationProjectRef(conversation, projects);
  return [
    link('Browser', Globe, mobileBrowserPath(null, { kind: 'conversation', name: conversation.name }), 'The tabs of this chat'),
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

function ConversationTools({ conversation }: { conversation: Conversation }) {
  const [open, setOpen] = useState(false);
  const { data: projects } = useQuery({ queryKey: MOBILE_PROJECTS_QUERY_KEY, queryFn: fetchMobileProjects, staleTime: 60_000, enabled: open });
  const close = () => setOpen(false);
  return (
    <>
      <button
        type="button"
        aria-label="Chat tools"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
        className="flex min-h-touch min-w-touch shrink-0 items-center justify-center text-foreground active:bg-muted"
      >
        <LayoutGrid className="h-5 w-5" aria-hidden />
      </button>
      {open && (
        <PhoneSheet title="Chat tools" onClose={close} name="phone-chat-tools">
          <div className="-mx-4">
            <PhoneLinkList
              label="Chat tools"
              links={conversationActions(conversation, projects ?? []).map((action) => ({
                ...action,
                onOpen: () => {
                  close();
                  action.onOpen();
                },
              }))}
            />
          </div>
        </PhoneSheet>
      )}
    </>
  );
}

/** The button in a chat's header that opens the chat's tools; nothing for a chat of a linked machine. */
export function ConversationActionSlot({ conversation }: { conversation: Conversation }) {
  const machine = machineKeyOf(usePhoneCapabilities());
  if (conversationActions(conversation, []).length === 0) return null;
  return <ConversationTools key={phoneSlotKey(machine, { kind: 'conversation', id: conversation.name })} conversation={conversation} />;
}
