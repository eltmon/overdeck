import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';
import { settingsPathText, settingsPlaceHref, tailnetDashboardUrl, type SettingsPlaceId } from '@overdeck/contracts';

import { loadMachines, MACHINES_QUERY_KEY } from '../Settings/anywhere/machinesApi';

/**
 * A settings path in a conversation of another machine names a setting of that machine (PAN-7826).
 * It opens that machine's dashboard when a tailnet address is known, else it says where the setting
 * is. It never opens the settings of this machine.
 */
export function LinkedMachineSettingsLink({ place, target, className, children }: {
  place: SettingsPlaceId | null;
  /** The machine part of the linked conversation name. */
  target: string;
  className?: string;
  children: ReactNode;
}) {
  const { data } = useQuery({ queryKey: MACHINES_QUERY_KEY, queryFn: loadMachines });
  const machine = data?.links.find((link) => link.environmentId === target || link.label === target);
  const label = machine?.label ?? 'the linked machine';
  const path = place === null ? 'Settings' : settingsPathText(place);
  const dashboard = machine ? tailnetDashboardUrl(machine) : null;
  if (dashboard) {
    return (
      <a href={new URL(settingsPlaceHref(place), dashboard).href} target="_blank" rel="noopener noreferrer" title={`Open ${path} on ${label}`} className={className}>
        {children}
      </a>
    );
  }
  // A function: the toast wrapper would link a string to the settings of this machine.
  const tell = () => toast.message(() => <>{`This setting is on ${label}. Open Overdeck on that machine: ${path}.`}</>);
  return (
    <button type="button" title={`${path} on ${label}`} className={className} onClick={tell}>
      {children}
    </button>
  );
}
