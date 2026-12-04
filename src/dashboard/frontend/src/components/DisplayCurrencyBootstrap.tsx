/** Fetches the resolved display currency once an hour and feeds the store (PAN-6010 WI-8). Renders nothing. */
import type { DisplayCurrencyResponse } from '@overdeck/contracts';
import { useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';

import { useDisplayCurrencyStore } from '../lib/displayCurrency';

export function DisplayCurrencyBootstrap() {
  const setResponse = useDisplayCurrencyStore((state) => state.setResponse);
  const query = useQuery({
    queryKey: ['display-currency'],
    queryFn: async (): Promise<DisplayCurrencyResponse> => {
      const response = await fetch('/api/costs/display-currency');
      if (!response.ok) throw new Error('Failed to load display currency');
      return response.json();
    },
    refetchInterval: 3_600_000,
    retry: false,
  });

  useEffect(() => {
    if (query.data) setResponse(query.data);
  }, [query.data, setResponse]);

  return null;
}
