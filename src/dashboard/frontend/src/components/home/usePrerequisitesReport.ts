import { useQuery } from '@tanstack/react-query';
import type { GetSetUpReport } from './setUpReport';

/** The checks of the server with the same key and options as `useGetSetUpReport`, without its install jobs. */
export function usePrerequisitesReport() {
  return useQuery({
    queryKey: ['prerequisites'],
    queryFn: async (): Promise<GetSetUpReport> => {
      const res = await fetch('/api/prerequisites');
      if (!res.ok) throw new Error('Failed to check prerequisites');
      return res.json();
    },
    staleTime: 5 * 60_000,
    retry: 1,
  });
}
