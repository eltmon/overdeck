/**
 * PAN-2908 · C-SIMPLE — home-tab switch: simple mode renders "My work"; advanced renders the existing HomePage.
 * An issue looks the same in both modes (PAN-8033).
 */
import { useUiMode } from '../../lib/simple/uiMode';
import { SimpleHomePage } from './SimpleHomePage';

interface HomeSwitchProps {
  advanced: React.ReactNode;
}

export function HomeSwitch({ advanced }: HomeSwitchProps) {
  const mode = useUiMode((s) => s.mode);
  return mode === 'simple' ? <SimpleHomePage /> : <>{advanced}</>;
}
