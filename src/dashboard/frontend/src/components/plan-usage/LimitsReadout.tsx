/**
 * PAN-6057 WI-29: the composer's limits readout — a button left of the context
 * meter showing the conversation's plan windows ("5h 40% wk 20%"), with a
 * panel of every window, the pool when there are several accounts, a "Set up"
 * row when the provider is not configured, and the context with its
 * auto-compact tick. Mockup state c-readout. Hidden when the conversation has
 * no plan-usage provider or the viewer turned it off in Settings → Usage.
 * PAN-6223: the icon is `CircleGauge`, whose circle is closed at the bottom;
 * the open-bottomed `Gauge` read as clipped at 12 px.
 */
import { useEffect, useRef, useState } from 'react';
import { CircleGauge } from 'lucide-react';
import { planUsageProviderForModel } from '@overdeck/contracts';
import { autoCompactThresholdTokens, formatContextWindowTokens, type ContextWindowSnapshot } from '../../lib/contextWindow';
import { openSettingsSection } from '../../lib/settingsSection';
import { selectPlanUsage, useDashboardStore } from '../../lib/store';
import { ProviderLimitRows } from './ProviderLimitRows';
import { activeAccount, shownPercent, unitWord } from './usageFormat';
import { useNow } from './useNow';
import { usePlanUsagePrefs } from './usePlanUsagePrefs';

export interface LimitsReadoutProps {
  model: string | null;
  harness: string | null;
  contextUsage: ContextWindowSnapshot | null;
}

function ContextRow({ usage, harness }: { usage: ContextWindowSnapshot; harness: string | null }) {
  const max = usage.maxTokens;
  const percent = max ? Math.min(100, (usage.usedTokens / max) * 100) : 0;
  const threshold = autoCompactThresholdTokens(max, harness);
  const tick = threshold !== null && max ? Math.min(100, (threshold / max) * 100) : null;
  return (
    <div className="flex items-center gap-2 px-1.5 py-1 text-[12px]" data-testid="limits-readout-context">
      <span className="w-[88px] shrink-0 text-muted-foreground">Context</span>
      <span className="relative inline-block h-[5px] w-[96px] shrink-0 rounded-sm bg-muted">
        <i className="absolute inset-y-0 left-0 rounded-sm bg-muted-foreground" style={{ width: `${percent}%` }} />
        {tick !== null && <b className="absolute -bottom-0.5 -top-0.5 -ml-px w-[1.5px] rounded-sm bg-foreground" style={{ left: `${tick}%` }} />}
      </span>
      <span className="ml-auto font-mono-ui tabular-nums">
        {formatContextWindowTokens(usage.usedTokens)} / {formatContextWindowTokens(max)}
      </span>
    </div>
  );
}

export function LimitsReadout({ model, harness, contextUsage }: LimitsReadoutProps) {
  const [prefs] = usePlanUsagePrefs();
  const snapshot = useDashboardStore(selectPlanUsage);
  const nowMs = useNow();
  const [open, setOpen] = useState(false);
  const wrapperRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!wrapperRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const providerId = planUsageProviderForModel(model, harness);
  const provider = providerId ? snapshot?.providers.find((entry) => entry.id === providerId) ?? null : null;
  if (!prefs.composerReadout || !provider) return null;
  const account = activeAccount(provider);
  const notConfigured = !account || account.status === 'not_configured';
  const session = account?.windows.find((window) => window.kind === 'session');
  const weekly = account?.windows.find((window) => window.kind === 'weekly');

  // PAN-6714 FR-6: the title and the name (for when the text is hidden below
  // 720px of toolbar container width) have the provider and every shown
  // window's value, so the value is never lost to an ellipsis or a hidden
  // span. In the name the shown words stand as one run (PAN-8428).
  const readoutTitle = notConfigured
    ? `${provider.name} plan limits: not set up`
    : `${provider.name} plan limits: ${[
        session && `5h ${shownPercent(session.usedPercent, prefs.unit)}% ${unitWord(prefs.unit)}`,
        weekly && `wk ${shownPercent(weekly.usedPercent, prefs.unit)}% ${unitWord(prefs.unit)}`,
      ].filter(Boolean).join(' · ')}`;
  const readoutName = notConfigured
    ? readoutTitle
    : `${provider.name} plan limits: ${[
        session && `5h ${shownPercent(session.usedPercent, prefs.unit)}%`,
        weekly && `wk ${shownPercent(weekly.usedPercent, prefs.unit)}%`,
      ].filter(Boolean).join(', ')} ${unitWord(prefs.unit)}`;

  return (
    <span ref={wrapperRef} className="relative inline-flex">
      <button
        type="button"
        className="list-row inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[12px]"
        title={readoutTitle}
        aria-label={readoutName}
        aria-expanded={open}
        data-testid="limits-readout"
        onClick={() => setOpen((value) => !value)}
      >
        <CircleGauge size={12} className="text-muted-foreground" aria-hidden />
        <span className="inline-flex items-center gap-1" data-limits-readout-text>
          {notConfigured ? (
            <span className="text-muted-foreground">Limits</span>
          ) : (
            <>
              {session && <><span className="text-muted-foreground">5h</span>{' '}<span className="font-mono-ui tabular-nums">{shownPercent(session.usedPercent, prefs.unit)}%</span>{' '}</>}
              {weekly && <><span className="text-muted-foreground">wk</span>{' '}<span className="font-mono-ui tabular-nums">{shownPercent(weekly.usedPercent, prefs.unit)}%</span></>}
            </>
          )}
        </span>
      </button>
      {open && (
        <div
          role="dialog"
          aria-label="Usage limits"
          data-testid="limits-readout-panel"
          className="absolute bottom-full right-0 z-50 mb-2 w-[300px] rounded-lg border border-border bg-popover p-2 text-popover-foreground shadow-lg"
        >
          <div className="px-1.5 pb-1 text-[12.5px]">
            <span className="font-medium">Usage limits</span>
            <span className="text-muted-foreground"> · {provider.name}{provider.plan ? ` · ${provider.plan}` : ''}</span>
          </div>
          {notConfigured ? (
            <div className="flex items-center justify-between px-1.5 py-1 text-[12px]" data-testid="limits-readout-setup">
              <span className="text-muted-foreground">Limits</span>
              <button type="button" className="rounded-md border border-border px-1.5 py-0.5 text-[11.5px]" onClick={() => openSettingsSection('usage')}>
                Set up
              </button>
            </div>
          ) : (
            <ProviderLimitRows provider={provider} unit={prefs.unit} nowMs={nowMs} />
          )}
          {contextUsage && <ContextRow usage={contextUsage} harness={harness} />}
        </div>
      )}
    </span>
  );
}
