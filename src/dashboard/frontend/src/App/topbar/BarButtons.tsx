/** The top bar's own icon buttons. The health menu shows the same ones when the bar is full (PAN-8332). */
import { History, Moon, Sun } from 'lucide-react';
import { useTheme } from '../../hooks/useTheme';

export function ThemeToggleButton() {
  const { theme, toggleTheme } = useTheme();
  const label = theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode';
  return (
    <button
      type="button"
      onClick={toggleTheme}
      aria-label={label}
      title={label}
      data-testid="topbar-theme"
      className="chrome-control rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
    >
      {theme === 'dark' ? <Sun className="h-4 w-4" aria-hidden="true" /> : <Moon className="h-4 w-4" aria-hidden="true" />}
    </button>
  );
}

export function ActivityFeedButton({ open, onToggle, className = '' }: { open: boolean; onToggle: () => void; className?: string }) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-label="Toggle activity feed"
      aria-pressed={open}
      title="Activity Feed (])"
      data-testid="topbar-activity-feed"
      className={`chrome-control rounded-md p-1.5 transition-colors hover:bg-accent focus:outline-none focus:ring-2 focus:ring-ring ${open ? 'bg-accent text-foreground' : 'text-muted-foreground hover:text-foreground'} ${className}`}
    >
      <History className="h-4 w-4" aria-hidden="true" />
    </button>
  );
}
