import { Beaker } from 'lucide-react';
import { type SettingsConfig } from '../types';
import { settingsPlaceLabel } from '@overdeck/contracts';
import { settingsPlaceProps } from '../settingsPlace';

interface ExperimentalSectionProps {
  formData: SettingsConfig;
  onSettingsChange: (next: SettingsConfig, opts?: { debounce?: boolean }) => void;
}

export function ExperimentalSection({
  formData,
  onSettingsChange,
}: ExperimentalSectionProps) {
  const handleRtkToggle = (enabled: boolean) => {
    onSettingsChange({
      ...formData,
      agents: {
        ...formData.agents,
        rtk: {
          ...formData.agents?.rtk,
          enabled,
        },
      },
    });
  };

  return (
    <section
      {...settingsPlaceProps('experimental')}
      data-testid="experimental-section"
      aria-label={settingsPlaceLabel('experimental')}
      className="py-6 scroll-mt-4 border-t border-warning/30 mt-4"
    >
      <h2 className="text-foreground text-base font-semibold tracking-tight mb-4 flex items-center gap-2">
        <Beaker className="w-4 h-4 text-warning" />
        {settingsPlaceLabel('experimental')}
      </h2>
      <p className="text-xs text-muted-foreground mb-3">
        Features that we still try out. They may change or go away without notice.
      </p>
      <div className="space-y-1">
        <div className="flex items-center justify-between gap-4 px-4 py-3 rounded-lg hover:bg-muted/30 transition-colors">
          <div className="min-w-0">
            <span className="text-sm font-medium text-foreground">RTK Bash compression</span>
            <p className="text-xs text-muted-foreground mt-0.5">
              Filters Bash command outputs through rtk-ai/rtk to reduce token consumption. Opt-in.
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={Boolean(formData.agents?.rtk?.enabled)}
            aria-label="Enable RTK Bash compression"
            data-testid="experimental-rtk-toggle"
            onClick={() => handleRtkToggle(!formData.agents?.rtk?.enabled)}
            className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 disabled:opacity-50 ${
              formData.agents?.rtk?.enabled ? 'bg-primary' : 'bg-muted'
            }`}
          >
            <span className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
              formData.agents?.rtk?.enabled ? 'translate-x-[18px]' : 'translate-x-[3px]'
            }`} />
          </button>
        </div>
      </div>
    </section>
  );
}
