import { useState } from 'react';
import { toast } from 'sonner';
import { AlertTriangle, Loader2, ExternalLink } from 'lucide-react';
import { SensitiveText } from './SensitiveText';
import { useCodexAuthStatus } from '../hooks/useCodexAuthStatus';
import { setReauthSession } from '../lib/pending-codex-spawn';

/** Name the store that is bad so a report says which copy to look at. */
const SOURCE_LABEL: Record<'native' | 'cliproxy', string> = {
  native: '~/.codex',
  cliproxy: 'CLIProxy copy',
};

// Module-level, not inside the component: a dynamic import() in a component
// body or closure is itself a React Compiler skip (NFR-2). A plain function
// the compiler never analyzes keeps the component compiled.
const loadTerminalPanel = () => import('./TerminalPanel');

export function CodexAuthBanner() {
  const { data: authStatus } = useCodexAuthStatus();
  const [spawning, setSpawning] = useState(false);

  if (!authStatus) return null;
  if (authStatus.status !== 'expired' && authStatus.status !== 'burned') {
    return null;
  }

  const handleReauth = async () => {
    setSpawning(true);
    try {
      const res = await fetch('/api/settings/codex-reauth', { method: 'POST' });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || `Failed to spawn re-auth session (${res.status})`);
      }
      const { sessionName, statusToken } = await res.json() as { sessionName: string; statusToken: string };
      setReauthSession(sessionName, statusToken);
      toast.success('Re-authentication session started — opening terminal…');
      // PAN-2973: open the re-auth terminal in a popup instead of navigating
      // this tab away — a full-document navigation tears down the dashboard
      // SPA and unmounts useCodexAutoRetry, which polls re-auth completion.
      const { popoutTerminal } = await loadTerminalPanel();
      popoutTerminal(sessionName, 'Codex re-authentication');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to start re-authentication');
    } finally {
      setSpawning(false);
    }
  };

  return (
    <div className="bg-warning/10 border-b-2 border-warning/40 px-4 py-3 flex items-center gap-3 shrink-0">
      <AlertTriangle className="w-5 h-5 text-warning-foreground shrink-0" />
      <p className="text-warning-foreground text-sm font-semibold flex-1">
        Codex authentication {authStatus.status}
        {authStatus.source && (
          <span className="font-normal ml-1 opacity-80">({SOURCE_LABEL[authStatus.source]})</span>
        )}
        {' '}— Codex-routed agents (gpt-5.x, o3, o4-mini) will fail.
        {authStatus.email && (
          <span className="font-normal ml-1 opacity-80">(<SensitiveText value={authStatus.email} className="text-sm" />)</span>
        )}
        {authStatus.affectedAgents && authStatus.affectedAgents.length > 0 && (
          <span className="font-normal ml-1 opacity-80">
            — {authStatus.affectedAgents.length} Codex session{authStatus.affectedAgents.length === 1 ? '' : 's'} failing on a revoked sign-in
          </span>
        )}
      </p>
      <button
        onClick={handleReauth}
        disabled={spawning}
        className="px-3 py-1.5 bg-warning/20 hover:bg-warning/30 text-warning-foreground text-sm font-semibold rounded-md transition-colors disabled:opacity-50 disabled:cursor-not-allowed shrink-0 flex items-center gap-1.5"
      >
        {spawning ? (
          <>
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            Starting…
          </>
        ) : (
          <>
            <ExternalLink className="w-3.5 h-3.5" />
            Re-authenticate
          </>
        )}
      </button>
    </div>
  );
}
