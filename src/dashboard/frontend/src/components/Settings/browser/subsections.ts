/**
 * The sub-sections of Settings → Browser (PAN-6044, PRD §5.15, D-11). A later pillar adds a
 * sub-section by adding one component and one entry here; BrowserSection renders them in order
 * under an `h3` with their id and links to each from its in-page nav.
 */
import type { ComponentType } from 'react';
import { AgentsPanel } from './AgentsPanel';
import { CookiesPanel } from './CookiesPanel';
import { DesktopPanel } from './DesktopPanel';
import { EnginePanel } from './EnginePanel';
import { ExtensionsPanel } from './ExtensionsPanel';
import { GeneralPanel } from './GeneralPanel';
import { IdentityPanel } from './IdentityPanel';
import { PasswordsPanel } from './PasswordsPanel';
import { NetworkPanel } from './NetworkPanel';
import { ProfilesPanel } from './ProfilesPanel';
import { SiteSettingsPanel } from './SiteSettingsPanel';

export interface BrowserSettingsSubsection {
  readonly id: string;
  readonly label: string;
  readonly Component: ComponentType;
}

export const BROWSER_SETTINGS_SUBSECTIONS: readonly BrowserSettingsSubsection[] = [
  { id: 'browser-engine', label: 'Engine', Component: EnginePanel },
  { id: 'browser-general', label: 'General', Component: GeneralPanel },
  // PAN-6047: dev-server discovery, localhost labels, linked machines, the upstream proxy.
  { id: 'browser-network', label: 'Network', Component: NetworkPanel },
  { id: 'browser-profiles', label: 'Profiles', Component: ProfilesPanel },
  { id: 'browser-cookies', label: 'Session & cookies', Component: CookiesPanel },
  { id: 'browser-sites', label: 'Site settings', Component: SiteSettingsPanel },
  { id: 'browser-identity', label: 'Browser identity', Component: IdentityPanel },
  // PAN-6046 (design state 47): saved passwords and passkeys.
  { id: 'browser-passwords', label: 'Passwords & passkeys', Component: PasswordsPanel },
  // PAN-6042 (design state 48): agent browser use.
  { id: 'browser-agents', label: 'Agents & memory', Component: AgentsPanel },
  // PAN-6048 (P12): Manifest V3 extensions.
  { id: 'browser-extensions', label: 'Extensions', Component: ExtensionsPanel },
  // PAN-6050 (D-20): native tabs, the preview tunnel, forwarded ports and the default browser.
  { id: 'browser-desktop', label: 'Desktop app', Component: DesktopPanel },
];
