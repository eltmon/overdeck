// Mounts the standalone wiki viewer page (PAN-6403). The Vite app in
// packages/okf/web calls this with its root element.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createRoot } from 'react-dom/client'

import { useTheme } from '../../../hooks/useTheme'
import { StandaloneWikiApp } from './StandaloneWikiApp'

export function mountStandaloneWiki(element: HTMLElement): void {
  // D17: follow the operating system. setLocalTheme writes no storage and sends no request.
  const media = window.matchMedia('(prefers-color-scheme: dark)')
  const applyTheme = () => useTheme.getState().setLocalTheme(media.matches ? 'dark' : 'light')
  applyTheme()
  media.addEventListener('change', applyTheme)

  // No retry (it would start a timer) and no built-in focus refetch: WikiSource.subscribe does that (D8).
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } })
  createRoot(element).render(
    <QueryClientProvider client={queryClient}>
      <StandaloneWikiApp />
    </QueryClientProvider>,
  )
}
