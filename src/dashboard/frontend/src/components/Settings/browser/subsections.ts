/**
 * The sub-sections of Settings → Browser (PAN-6044, PRD §5.15, D-11). A later pillar adds a
 * sub-section by adding one component and one entry here; BrowserSection renders them in order
 * under an `h3` with their id and links to each from its in-page nav.
 */
import type { ComponentType } from 'react';
import { settingsPlaceLabel, type SettingsPlaceId } from '@overdeck/contracts';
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
  readonly id: SettingsPlaceId;
  readonly label: string;
  readonly Component: ComponentType;
}

export const BROWSER_SETTINGS_SUBSECTIONS: readonly BrowserSettingsSubsection[] = [
  { id: 'browser-engine', label: settingsPlaceLabel('browser-engine'), Component: EnginePanel },
  { id: 'browser-general', label: settingsPlaceLabel('browser-general'), Component: GeneralPanel },
  // PAN-6047: dev-server discovery, localhost labels, linked machines, the upstream proxy.
  { id: 'browser-network', label: settingsPlaceLabel('browser-network'), Component: NetworkPanel },
  { id: 'browser-profiles', label: settingsPlaceLabel('browser-profiles'), Component: ProfilesPanel },
  { id: 'browser-cookies', label: settingsPlaceLabel('browser-cookies'), Component: CookiesPanel },
  { id: 'browser-sites', label: settingsPlaceLabel('browser-sites'), Component: SiteSettingsPanel },
  { id: 'browser-identity', label: settingsPlaceLabel('browser-identity'), Component: IdentityPanel },
  // PAN-6046 (design state 47): saved passwords and passkeys.
  { id: 'browser-passwords', label: settingsPlaceLabel('browser-passwords'), Component: PasswordsPanel },
  // PAN-6042 (design state 48): agent browser use.
  { id: 'browser-agents', label: settingsPlaceLabel('browser-agents'), Component: AgentsPanel },
  // PAN-6048 (P12): Manifest V3 extensions.
  { id: 'browser-extensions', label: settingsPlaceLabel('browser-extensions'), Component: ExtensionsPanel },
  // PAN-6050 (D-20): native tabs, the preview tunnel, forwarded ports and the default browser.
  { id: 'browser-desktop', label: settingsPlaceLabel('browser-desktop'), Component: DesktopPanel },
];
