import { createContext, useContext } from 'react';

export type SettingsTab = 'general' | 'integrations';
export type SettingsSection = 'Playback' | 'Spoilers' | 'Interface' | 'Notifications';
export type OpenSettings = (
  tab: SettingsTab,
  invoker: HTMLElement | null,
  afterCatalogSaved?: () => void,
  initialSection?: SettingsSection,
) => void;

export const SettingsContext = createContext<OpenSettings>(() => {});

export function useSettings() {
  return useContext(SettingsContext);
}
