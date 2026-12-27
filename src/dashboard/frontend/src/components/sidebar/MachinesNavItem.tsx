/**
 * The left menu's "Machines" entry (PAN-4869): a shortcut to Settings → Anywhere
 * with the number of linked machines online. Not a Tab — every Tab maps to a URL —
 * so it never shows the active highlight. Shares MACHINES_QUERY_KEY so link/unlink
 * invalidations refresh the count.
 */
import { useQuery } from '@tanstack/react-query';
import { Network } from 'lucide-react';
import { loadMachines, MACHINES_QUERY_KEY } from '../Settings/anywhere/machinesApi';
import { MenuButton } from '../frame/MenuButton';
import { usePageStatusPolling } from '../../lib/pageStatusPush';
import { requestSettingsSection } from '../../lib/settingsSection';

export function useOnlineMachineCount(): number {
  const { data } = useQuery({ queryKey: MACHINES_QUERY_KEY, queryFn: loadMachines, staleTime: 15_000, ...usePageStatusPolling('machines', 30_000) });
  return Array.isArray(data?.links) ? data.links.filter((l) => l.state === 'online').length : 0;
}

export function MachinesNavItem({ open, onOpenSettings }: {
  /** The menu shows names beside its icons. */
  open: boolean;
  onOpenSettings: () => void;
}) {
  const online = useOnlineMachineCount();
  const state = online > 0 ? `${online} online` : null;
  return (
    <MenuButton
      testId="sidebar-machines"
      label="Machines"
      icon={Network}
      open={open}
      onClick={() => { requestSettingsSection('anywhere'); onOpenSettings(); }}
      state={state}
      dot={state && 'bg-muted-foreground'}
      trailing={state && <span data-testid="sidebar-machines-online">{state}</span>}
    />
  );
}
