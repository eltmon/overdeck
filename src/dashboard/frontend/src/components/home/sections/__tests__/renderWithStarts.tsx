/** PAN-7978: renders Home sections whose rows start issues; a start needs the query client and the dialogs. */
import type { ReactElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { DialogProvider } from '../../../DialogProvider';

export function renderWithStarts(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(ui, {
    wrapper: ({ children }) => <QueryClientProvider client={client}><DialogProvider>{children}</DialogProvider></QueryClientProvider>,
  });
}
