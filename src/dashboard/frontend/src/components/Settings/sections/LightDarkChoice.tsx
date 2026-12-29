import { Check, Moon, Sun } from 'lucide-react';
import { useTheme } from '../../../hooks/useTheme';

const CHOICES = [
  { id: 'light', label: 'Light', Icon: Sun },
  { id: 'dark', label: 'Dark', Icon: Moon },
] as const;

/** Light or dark on the page (PAN-7928). Same store as the button in the top bar, so the two agree. */
export function LightDarkChoice() {
  const theme = useTheme((state) => state.theme);
  const setTheme = useTheme((state) => state.setTheme);

  return (
    <div className="mb-6">
      <span id="light-dark-title" className="text-sm font-medium text-foreground">Light or dark</span>
      <div role="group" aria-labelledby="light-dark-title" className="mt-2 flex flex-wrap gap-3">
        {CHOICES.map(({ id, label, Icon }) => {
          const isSelected = theme === id;
          return (
            <button
              key={id}
              type="button"
              aria-pressed={isSelected}
              data-testid={`light-dark-${id}`}
              onClick={() => setTheme(id)}
              className={`flex min-h-11 min-w-32 items-center gap-2 rounded-lg border px-4 text-sm font-medium text-foreground transition-colors focus-visible:ring-2 focus-visible:ring-primary ${
                isSelected ? 'border-primary bg-muted ring-1 ring-primary' : 'border-border bg-background/60 hover:border-muted-foreground hover:bg-muted/30'
              }`}
            >
              <Icon aria-hidden="true" size={16} />
              {label}
              {isSelected && <Check aria-hidden="true" size={16} className="ml-auto text-primary" />}
            </button>
          );
        })}
      </div>
    </div>
  );
}
