import { useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { cn } from '../../../lib/utils';

export interface SettingsSectionProps {
  id: string;
  /** Set together with `id` by `settingsPlaceProps`. */
  'data-settings-place'?: string;
  title: string;
  description?: string;
  children: ReactNode;
  collapsible?: boolean;
  defaultOpen?: boolean;
  actions?: ReactNode;
}

export function SettingsSection({
  id,
  'data-settings-place': place,
  title,
  description,
  children,
  collapsible = false,
  defaultOpen = true,
  actions,
}: SettingsSectionProps) {
  const [open, setOpen] = useState(defaultOpen);

  return (
    <section id={id} data-settings-place={place} className="py-6 first:pt-0 scroll-mt-4">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 mb-4">
        <div className="flex items-center gap-3 min-w-0">
          {collapsible ? (
            <button
              type="button"
              onClick={() => setOpen(!open)}
              className="flex items-center gap-2 text-left group"
              aria-expanded={open}
              aria-controls={`${id}-content`}
            >
              <h2 className="text-foreground text-base font-semibold tracking-tight">
                {title}
              </h2>
              <ChevronDown
                className={cn(
                  'w-4 h-4 text-muted-foreground transition-transform',
                  !open && '-rotate-90'
                )}
              />
            </button>
          ) : (
            <h2 className="text-foreground text-base font-semibold tracking-tight">
              {title}
            </h2>
          )}
          {description && (
            <span className="text-muted-foreground text-sm hidden @lg:inline">
              — {description}
            </span>
          )}
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
      {(!collapsible || open) && (
        <div id={`${id}-content`} className="space-y-1">
          {children}
        </div>
      )}
    </section>
  );
}
