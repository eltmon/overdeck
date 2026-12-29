/**
 * Phone app entry (PAN-4837 D-3). Static imports are hoisted, so only modules that never read
 * `__OVERDECK_NATIVE__` or capture `fetch` (the stylesheets, React DOM, the channel shims and the
 * session) are imported statically. The shims are installed before the shell, and through it every
 * frontend module, loads, so no module can capture the unshimmed `fetch` or `WebSocket` (H-3). The
 * request-failure observer (PAN-5100) is installed after the shims (and the optional request log)
 * and before the shell, so it wraps the shimmed `fetch` and sees every request the app makes.
 * The stored interface theme (PAN-7975) is checked and applied here, before React renders.
 */
import '../../../src/dashboard/frontend/src/index.css';
// PAN-7942: every theme, in the dashboard's order (its main.tsx), because a later sheet wins.
import '../../../src/dashboard/frontend/src/themes/blueprint.css';
import '../../../src/dashboard/frontend/src/themes/studio.css';

import { installChannelShims } from '@overdeck/anywhere-channel/web';
import { createRoot } from 'react-dom/client';

import { installUrlParsePolyfill } from '../../../src/dashboard/frontend/src/lib/parseUrl';
import { applyPhoneTheme } from './shell/phoneTheme';
import { installRequestLog } from './shell/requestLog';
import { currentMachine } from './shell/session';

(globalThis as { __OVERDECK_NATIVE__?: boolean }).__OVERDECK_NATIVE__ = true;
// PAN-6051: iOS WebKit before 18 has no URL.parse, which shared frontend code calls.
installUrlParsePolyfill();
applyPhoneTheme();

installChannelShims({ currentMachine });
if (import.meta.env.VITE_OVERDECK_REQUEST_LOG === '1') installRequestLog();

void import('../../../src/dashboard/frontend/src/lib/requestFailures')
  .then(({ installRequestFailureObserver }) => {
    installRequestFailureObserver({ client: 'phone' });
  })
  .catch(() => {
    // Telemetry must never block boot: continue without the observer.
  })
  .then(() => import('./shell/ShellApp'))
  .then(({ default: ShellApp }) => {
    createRoot(document.getElementById('root')!).render(<ShellApp />);
  });
