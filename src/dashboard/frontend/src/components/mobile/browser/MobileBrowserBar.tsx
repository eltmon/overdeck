/**
 * MobileBrowserBar — the phone tab viewer's bottom bar (PAN-6051 D-3, FR-2, WI-9): Back, Forward,
 * Reload or Stop, the address field and the More button. The address field shows the page's host;
 * tapping it edits the full URL, and Go resolves the text as the desktop omnibox does (a URL, or a
 * search with the configured engine). Controls sit at the bottom, as in Orca's and t3code's mobile
 * browsers, and every target is at least `touch` high and wide.
 */
import { ArrowLeft, ArrowRight, Keyboard, MoreHorizontal, RotateCw, X } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { parseUrl } from '../../../lib/parseUrl';

export interface MobileBrowserBarProps {
  readonly url: string;
  readonly loading: boolean;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  /** Input reaches the page only while this phone controls the tab. */
  readonly controlling: boolean;
  readonly onBack: () => void;
  readonly onForward: () => void;
  readonly onReload: () => void;
  readonly onStop: () => void;
  /** The typed text, to resolve and open. */
  readonly onGo: (text: string) => void;
  /** Type on page: raises the phone keyboard into the page (WI-13). */
  readonly onTypeOnPage?: () => void;
  /** Opens the More menu (WI-10). */
  readonly onMore?: () => void;
}

const hostOf = (url: string) => parseUrl(url)?.host || url;

function BarButton({ label, disabled, onClick, children }: { label: string; disabled?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className="flex min-h-touch min-w-touch shrink-0 items-center justify-center text-foreground active:bg-muted disabled:text-muted-foreground"
    >
      {children}
    </button>
  );
}

export function MobileBrowserBar(props: MobileBrowserBarProps) {
  const { url, loading, canGoBack, canGoForward, controlling } = props;
  const [editing, setEditing] = useState<string | null>(null);
  const shown = url ? hostOf(url) : 'Search or type a URL';
  return (
    <div
      data-component="mobile-browser-bar"
      className="flex shrink-0 items-center gap-1 border-t border-border bg-card px-1 pb-[env(safe-area-inset-bottom)]"
    >
      {editing === null && (
        <>
          <BarButton label="Back" disabled={!controlling || !canGoBack} onClick={props.onBack}>
            <ArrowLeft className="h-5 w-5" aria-hidden />
          </BarButton>
          <BarButton label="Forward" disabled={!controlling || !canGoForward} onClick={props.onForward}>
            <ArrowRight className="h-5 w-5" aria-hidden />
          </BarButton>
          {loading ? (
            <BarButton label="Stop" disabled={!controlling} onClick={props.onStop}>
              <X className="h-5 w-5" aria-hidden />
            </BarButton>
          ) : (
            <BarButton label="Reload" disabled={!controlling} onClick={props.onReload}>
              <RotateCw className="h-5 w-5" aria-hidden />
            </BarButton>
          )}
        </>
      )}
      <form
        className="flex min-w-0 flex-1"
        onSubmit={(event) => {
          event.preventDefault();
          const text = (editing ?? '').trim();
          setEditing(null);
          if (text) props.onGo(text);
        }}
      >
        {editing === null ? (
          <button
            type="button"
            aria-label={`Address: ${shown}`}
            disabled={!controlling}
            onClick={() => setEditing(url)}
            className="flex min-h-touch min-w-0 flex-1 items-center rounded-md bg-muted px-3 text-left text-sm text-foreground disabled:text-muted-foreground"
          >
            <span className="truncate font-mono-ui">{shown}</span>
          </button>
        ) : (
          <>
            <input
              aria-label="Address"
              autoFocus
              type="text"
              inputMode="url"
              enterKeyHint="go"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              value={editing}
              onChange={(event) => setEditing(event.target.value)}
              onBlur={(event) => {
                // Leaving the field without Go keeps the page where it is.
                if (!event.currentTarget.form?.contains(event.relatedTarget as Node | null)) setEditing(null);
              }}
              className="min-h-touch min-w-0 flex-1 rounded-md border border-border bg-muted px-3 font-mono-ui text-sm text-foreground outline-none"
            />
            <button type="submit" className="min-h-touch shrink-0 px-3 text-sm font-medium text-foreground">
              Go
            </button>
          </>
        )}
      </form>
      {editing === null && props.onTypeOnPage && (
        <BarButton label="Type on page" disabled={!controlling} onClick={props.onTypeOnPage}>
          <Keyboard className="h-5 w-5" aria-hidden />
        </BarButton>
      )}
      {editing === null && props.onMore && (
        <BarButton label="More" onClick={props.onMore}>
          <MoreHorizontal className="h-5 w-5" aria-hidden />
        </BarButton>
      )}
    </div>
  );
}
