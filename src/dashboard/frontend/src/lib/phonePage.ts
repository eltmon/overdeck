import { isMobileShellPath } from './appearance';
import { isNativeShell } from './nativeShell';

/**
 * True on the `/m` page and in the phone app, which cannot start a program on the computer
 * (PAN-7869 D-7). It reads the address and not a React context: the file over the page is
 * mounted outside `MobileApp`.
 */
export function isPhonePage(): boolean {
  return isNativeShell() || isMobileShellPath(window.location.pathname);
}
