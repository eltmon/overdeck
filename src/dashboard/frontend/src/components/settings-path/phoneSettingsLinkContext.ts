/**
 * What a tap on a settings path does on the phone (PAN-7826). `MobileApp` provides it. Kept in its
 * own module so the desktop bundle does not load the phone's sheets.
 */
import { createContext } from 'react';
import type { SettingsPlaceId } from '@overdeck/contracts';

/** `conversationName`: the transcript the path is in, which may belong to a linked machine. */
export type OpenPhoneSettingsLink = (place: SettingsPlaceId | null, conversationName: string | null) => void;

export const PhoneSettingsLinkContext = createContext<OpenPhoneSettingsLink | null>(null);
