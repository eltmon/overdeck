/**
 * A tap on a settings path on the phone (PAN-7826). The settings page belongs to the computer, so a
 * sheet says where the setting is. A place the phone has too, such as Appearance, opens the phone's
 * own settings: the settings sheet on `/m`, the app's settings screen in the phone app.
 */
import { useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { parseLinkedConversationName, settingsPathText, settingsPlaceChain, type SettingsPlaceId } from '@overdeck/contracts';

import { PhoneSettingsLinkContext, type OpenPhoneSettingsLink } from '../settings-path/phoneSettingsLinkContext';
import { MobileSheet, SheetItem } from './browser/MobileSheet';
import { machineLabelOf, usePhoneCapabilities } from './phoneCapabilities';

interface MobileSettingsLinkProviderProps {
  /** Opens the settings sheet of `/m`; absent in the phone app. */
  openSettingsSheet?: () => void;
  children: ReactNode;
}

export function MobileSettingsLinkProvider({ openSettingsSheet, children }: MobileSettingsLinkProviderProps) {
  const capabilities = usePhoneCapabilities();
  const queryClient = useQueryClient();
  const [sheet, setSheet] = useState<{ path: string; machine: string; ownSettings: boolean } | null>(null);
  const close = () => setSheet(null);

  const machineOf = (conversationName: string | null): string | null => {
    if (conversationName === null || !parseLinkedConversationName(conversationName)) return null;
    const rows = queryClient.getQueriesData<{ name?: string; machineLabel?: string }>({ queryKey: ['mobile-conversation'] });
    return rows.find(([, row]) => row?.name === conversationName)?.[1]?.machineLabel ?? 'the linked machine';
  };
  const open: OpenPhoneSettingsLink = (place: SettingsPlaceId | null, conversationName) => {
    const linkedMachine = machineOf(conversationName);
    const onPhone = linkedMachine === null && place !== null && settingsPlaceChain(place).some((step) => step.phone);
    if (onPhone && openSettingsSheet) {
      openSettingsSheet();
      return;
    }
    setSheet({
      path: place === null ? 'Settings' : settingsPathText(place),
      machine: linkedMachine ?? machineLabelOf(capabilities),
      ownSettings: onPhone && capabilities?.openSettings !== undefined,
    });
  };

  return (
    <PhoneSettingsLinkContext.Provider value={open}>
      {children}
      {sheet && (
        <MobileSheet title={sheet.ownSettings ? 'Settings' : 'On the computer'} onClose={close}>
          <p className="text-sm text-foreground">
            {sheet.ownSettings
              ? `The phone has its own setting for this. The one of the computer is on ${sheet.machine}: ${sheet.path}`
              : `This setting is on ${sheet.machine}. Open there: ${sheet.path}`}
          </p>
          {sheet.ownSettings && (
            <SheetItem
              label="Open this phone's settings"
              onClick={() => {
                close();
                capabilities?.openSettings?.();
              }}
            />
          )}
        </MobileSheet>
      )}
    </PhoneSettingsLinkContext.Provider>
  );
}
