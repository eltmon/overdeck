import { useContext, type MouseEvent, type ReactNode } from 'react';
import { parseLinkedConversationName, settingsPathText, settingsPlaceHref, type SettingsPlaceId } from '@overdeck/contracts';

import { openSettingsSection } from '../../lib/settingsSection';
import { saveTranscriptReturn } from '../../lib/transcriptReturn';
import { useTranscriptConversation } from '../chat/TranscriptPullRequestLink';
import { LinkedMachineSettingsLink } from './LinkedMachineSettingsLink';
import { PhoneSettingsLinkContext } from './phoneSettingsLinkContext';
import { settingsLinkMode } from './settingsLinkMode';

/** For a text of the dashboard: the link keeps the colour of its sentence, so it fits a hint, a warning and a toast. */
export const SETTINGS_PATH_TEXT_LINK = 'underline underline-offset-2 hover:decoration-2';

interface SettingsPathLinkProps {
  /** `null`: the settings page itself. */
  place: SettingsPlaceId | null;
  className?: string;
  /** Called when a click shows the settings in this window, for example to close a dialog over them. */
  onNavigate?: () => void;
  children: ReactNode;
}

/** One step of a settings path, as a link to its place (PAN-7826). It only shows the place. */
export function SettingsPathLink({ place, className, onNavigate, children }: SettingsPathLinkProps) {
  const conversation = useTranscriptConversation();
  const openOnPhone = useContext(PhoneSettingsLinkContext);
  const mode = settingsLinkMode();
  if (mode === 'none') return <>{children}</>;
  if (mode === 'phone') {
    if (!openOnPhone) return <>{children}</>;
    return (
      <button type="button" className={className} onClick={() => openOnPhone(place, conversation?.conversationName ?? null)}>
        {children}
      </button>
    );
  }
  const linked = conversation && parseLinkedConversationName(conversation.conversationName);
  if (linked) {
    return <LinkedMachineSettingsLink place={place} target={linked.target} className={className}>{children}</LinkedMachineSettingsLink>;
  }

  const openHere = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (conversation) saveTranscriptReturn(event.currentTarget, conversation.conversationName);
    openSettingsSection(place);
    onNavigate?.();
  };
  return (
    <a
      href={settingsPlaceHref(place)}
      title={`Open ${place === null ? 'Settings' : settingsPathText(place)}`}
      className={className}
      {...(mode === 'tab' ? { target: '_blank', rel: 'noopener noreferrer' } : { onClick: openHere })}
    >
      {children}
    </a>
  );
}
