import type { ReactNode } from 'react';
import styles from './settingsColumn.module.css';

export interface SettingsLayoutProps {
  sidebar: ReactNode;
  children: ReactNode;
  header: ReactNode;
}

export function SettingsLayout({ sidebar, children, header }: SettingsLayoutProps) {
  return (
    <div className="flex flex-col h-full">
      {header}
      {/* Container queries (not viewport breakpoints): the settings column is
          squeezed by the app sidebar + activity feed, so layout must respond
          to the width actually available, not the window width. 630 px shows the
          section list from a 1400 px window on, with the default side panels (PAN-7480). */}
      <div className="flex-1 flex overflow-hidden @container/shell">
        <aside className="w-48 shrink-0 border-r border-border overflow-y-auto py-4 px-2 hidden @[630px]/shell:block">
          {sidebar}
        </aside>
        <div data-testid="settings-scroll" className="flex-1 overflow-y-auto">
          <div className={`${styles.column} max-w-[1200px] mx-auto px-3 @md/shell:px-6 @2xl/shell:px-10 py-6 @container`}>
            {children}
          </div>
        </div>
      </div>
    </div>
  );
}

export type SettingsSaveStatus = 'idle' | 'saving' | 'saved' | 'error';

export interface SettingsHeaderProps {
  title: string;
  /** Autosave status — every control persists on change; the header only reports. */
  status: SettingsSaveStatus;
  actions?: ReactNode;
}

export function SettingsHeader({ title, status, actions }: SettingsHeaderProps) {
  return (
    <div className="sticky top-0 z-30 bg-card/95 backdrop-blur-sm border-b border-border">
      <div className="flex items-center justify-between px-6 py-3">
        <h1 className="text-foreground text-lg font-semibold tracking-tight">
          {title}
        </h1>
        <div className="flex items-center gap-3">
          {actions}
          {status === 'idle' && (
            <span className="text-muted-foreground/60 text-xs">Changes save automatically</span>
          )}
          {status === 'saving' && (
            <span className="text-muted-foreground text-xs font-medium">Saving…</span>
          )}
          {status === 'saved' && (
            <span className="text-success text-xs font-medium">Saved</span>
          )}
          {status === 'error' && (
            <span className="text-destructive text-xs font-medium">Save failed — your last change was not saved</span>
          )}
        </div>
      </div>
    </div>
  );
}
