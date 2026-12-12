// PAN-6444: lazy() wrappers for the standalone popout routes App.tsx returns
// early for, so their chunks (and the chat-sharing stack they pull in) load
// only on the window that actually hits one of these routes.
import { lazy } from 'react';

export const SharedConversationRoute = lazy(() =>
  import('../components/chat/sharing/SharedConversationView').then((m) => ({ default: m.SharedConversationRoute })),
);

export const StandaloneTerminalRoute = lazy(() =>
  import('./StandaloneRoutes').then((m) => ({ default: m.StandaloneTerminalRoute })),
);

export const StandaloneConversationPopoutRoute = lazy(() =>
  import('./StandaloneRoutes').then((m) => ({ default: m.StandaloneConversationPopoutRoute })),
);

export const StandaloneDiffPopoutRoute = lazy(() =>
  import('./StandaloneRoutes').then((m) => ({ default: m.StandaloneDiffPopoutRoute })),
);

export const StandaloneFlywheelPopoutRoute = lazy(() =>
  import('./StandaloneRoutes').then((m) => ({ default: m.StandaloneFlywheelPopoutRoute })),
);

export const StandalonePaneRoute = lazy(() =>
  import('./StandalonePaneRoute').then((m) => ({ default: m.StandalonePaneRoute })),
);
