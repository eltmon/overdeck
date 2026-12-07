/**
 * PAN-6050 WI-20 (D-15): whether the attached desktop app has Touch ID passkeys configured for
 * native tabs. desktop-tabs sets the reader from the desktop channel; tab-passkeys reads it.
 * Kept in a leaf module so tab-passkeys needs no import of the desktop host.
 */
let reader: (() => boolean) | null = null;

export function setNativeTouchIdReader(next: (() => boolean) | null): void {
  reader = next;
}

export function nativeTouchIdAvailable(): boolean {
  return reader?.() ?? false;
}
