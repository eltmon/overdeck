import { useQuery } from '@tanstack/react-query';
import { useState, useRef, useEffect } from 'react';
import { ChevronDown, ChevronRight, Shield, ScrollText } from 'lucide-react';
import styles from './styles/command-deck.module.css';

/**
 * PAN-3917 (W4): deacon-lite keeps no specialist health table and no patrol
 * ledger. Its whole status is in-memory — running, last run, last error — so
 * this widget reports that and nothing it would have to invent.
 */
interface DeaconStatusData {
  isRunning: boolean;
  pid: number | null;
  startedAt: string | null;
  deaconLite: {
    running: boolean;
    intervalMs: number;
    lastRunAt: string | null;
    lastRunError: string | null;
  };
}

interface DeaconLogEntry {
  timestamp: string;
  level: 'info' | 'warn' | 'action' | 'error';
  message: string;
  cycle?: number;
}

async function fetchDeaconStatus(): Promise<DeaconStatusData> {
  const res = await fetch('/api/deacon/status');
  if (!res.ok) throw new Error('Failed to fetch deacon status');
  return res.json();
}

async function fetchDeaconLogs(): Promise<{ logs: DeaconLogEntry[] }> {
  const res = await fetch('/api/deacon/logs?limit=50');
  if (!res.ok) throw new Error('Failed to fetch deacon logs');
  return res.json();
}

function timeAgo(iso: string | undefined): string {
  if (!iso) return 'never';
  const ms = Date.now() - new Date(iso).getTime();
  if (ms < 0) return 'just now';
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ago`;
}

function formatLogTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return '';
  }
}

const LOG_LEVEL_COLORS: Record<string, string> = {
  info: 'var(--muted-foreground)',
  warn: 'var(--warning-foreground)',
  action: 'var(--primary-ink)',
  error: 'var(--destructive-foreground)',
};

const LOG_LEVEL_LABELS: Record<string, string> = {
  info: 'INF',
  warn: 'WRN',
  action: 'ACT',
  error: 'ERR',
};

export function DeaconStatus() {
  const [expanded, setExpanded] = useState(false);
  const [showLogs, setShowLogs] = useState(false);
  const logEndRef = useRef<HTMLDivElement>(null);

  const { data: status, isLoading } = useQuery({
    queryKey: ['deacon-status'],
    queryFn: fetchDeaconStatus,
    refetchInterval: 15000,
  });

  const { data: logData } = useQuery({
    queryKey: ['deacon-logs'],
    queryFn: fetchDeaconLogs,
    refetchInterval: showLogs ? 5000 : false,  // Only poll when logs are visible
    enabled: showLogs,
  });

  // Auto-scroll logs to bottom
  useEffect(() => {
    if (showLogs && logEndRef.current) {
      logEndRef.current.scrollIntoView({ behavior: 'smooth' });
    }
  }, [logData, showLogs]);

  if (!status) {
    return (
      <div className={styles.deaconPanel}>
        <div className={styles.deaconHeader}>
          <Shield size={12} style={{ color: 'var(--muted-foreground)', flexShrink: 0 }} />
          <span className={styles.deaconTitle}>Deacon</span>
          <span className={styles.deaconMeta}>
            {isLoading ? 'loading' : 'unavailable'}
          </span>
        </div>
      </div>
    );
  }

  const lastRunError = status.deaconLite.lastRunError;
  const logs = logData?.logs || [];

  return (
    <div className={styles.deaconPanel}>
      <button
        type="button"
        className={`${styles.deaconButton} ${styles.deaconHeader}`}
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <Shield size={12} style={{ color: status.isRunning ? 'var(--success-foreground)' : 'var(--muted-foreground)', flexShrink: 0 }} />
        <span className={styles.deaconTitle}>Deacon</span>
        <span className={styles.deaconMeta}>
          {status.isRunning ? timeAgo(status.deaconLite.lastRunAt ?? undefined) : 'stopped'}
        </span>
        {expanded ? (
          <ChevronDown size={12} style={{ color: 'var(--muted-foreground)', flexShrink: 0 }} />
        ) : (
          <ChevronRight size={12} style={{ color: 'var(--muted-foreground)', flexShrink: 0 }} />
        )}
      </button>

      {/* Expanded: last error + logs toggle */}
      {expanded && (
        <>
          {lastRunError && (
            <div className={styles.deaconActions}>
              <div className={styles.deaconAction}>Last patrol failed: {lastRunError}</div>
            </div>
          )}

          {/* Log toggle button */}
          <button
            type="button"
            className={`${styles.deaconButton} ${styles.deaconLogToggle}`}
            aria-expanded={showLogs}
            onClick={() => setShowLogs(!showLogs)}
          >
            <ScrollText size={10} style={{ color: 'var(--muted-foreground)', flexShrink: 0 }} />
            <span>{showLogs ? 'Hide logs' : 'Show logs'}</span>
          </button>

          {/* Log viewer */}
          {showLogs && (
            <div className={styles.deaconLogViewer}>
              {logs.length === 0 ? (
                <div className={styles.deaconLogEmpty}>No logs yet — waiting for patrol cycle...</div>
              ) : (
                logs.map((entry, i) => (
                  <div key={i} className={styles.deaconLogEntry}>
                    <span className={styles.deaconLogTime}>
                      {formatLogTime(entry.timestamp)}
                    </span>
                    <span
                      className={styles.deaconLogLevel}
                      style={{ color: LOG_LEVEL_COLORS[entry.level] || 'var(--muted-foreground)' }}
                    >
                      {LOG_LEVEL_LABELS[entry.level] || entry.level}
                    </span>
                    <span className={styles.deaconLogMessage}>{entry.message}</span>
                  </div>
                ))
              )}
              <div ref={logEndRef} />
            </div>
          )}
        </>
      )}
    </div>
  );
}
