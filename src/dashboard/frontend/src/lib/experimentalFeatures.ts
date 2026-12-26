import type { Tab } from '../components/Header';
import { readSettings } from './settingsRead';

export const EXPERIMENTAL_TAB_IDS = new Set<Tab>([
  'agents',
  'autopreso',
  'resources',
  // Not 'activity': its Feed holds Needs you, and Diagnostics is always available (PAN-6732).
  'sessions',
  'metrics',
  'health',
  'god-view',
]);

export async function fetchExperimentalFeaturesEnabled(): Promise<boolean> {
  const settings = await readSettings();
  return Boolean(settings?.experimental?.experimentalFeatures);
}

export function isExperimentalTab(tab: Tab): boolean {
  return EXPERIMENTAL_TAB_IDS.has(tab);
}
