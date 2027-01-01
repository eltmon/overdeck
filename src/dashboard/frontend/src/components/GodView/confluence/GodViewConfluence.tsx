import { useEffect, useMemo, useRef, useState } from 'react';
import { useDashboardStore, selectAgents } from '../../../lib/store';
import type { Agent } from '../../../types';
import { openIssueFromGodView } from '../openIssueFromGodView';
import { GodViewSidebar } from '../Sidebar';
import { BottomStrip } from './BottomStrip';
import { ConfluenceHelp } from './ConfluenceHelp';
import { HookBus } from './HookBus';
import { OrbTooltip } from './OrbTooltip';
import { RiverCanvas, type RiverCanvasHandle } from './RiverCanvas';
import { useConfluenceChoreography, useSweepChoreography } from './useConfluenceChoreography';
import { isClaimedLiveStatus, withObservedLiveness } from './liveness';
import { STAGES } from './model';
import type { ConfluenceData, ConfluenceOrb } from './useConfluenceData';
import { singleKeysOn } from '../../../lib/shortcuts/singleKeys';
import './confluence.css';

interface HoverState {
  orb: ConfluenceOrb;
  x: number;
  y: number;
  canvasWidth: number;
}

interface GodViewConfluenceProps {
  data: ConfluenceData;
  helpOpen: boolean;
  onHelpOpenChange: (open: boolean) => void;
  onToggleFullscreen: () => void;
}

function hasModalOrTextFocus(): boolean {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) return false;
  if (active.isContentEditable || active.matches('input, textarea, select')) return true;
  return active.closest('[role="dialog"], [aria-modal="true"]') !== null;
}

export function GodViewConfluence({
  data,
  helpOpen,
  onHelpOpenChange,
  onToggleFullscreen,
}: GodViewConfluenceProps) {
  const effectsRef = useRef<RiverCanvasHandle>(null);
  const { orbs, hookStream, meta } = data;
  const agentRows = useDashboardStore(selectAgents);
  const backendPanesById = useDashboardStore((state) => state.backendPanesById);
  // The sidebar donut reads agents as the terminal backend sees them — a stored `running` with no pane is stopped (PAN-3540).
  const agents = useMemo(
    () => withObservedLiveness(agentRows, backendPanesById) as unknown as Agent[],
    [agentRows, backendPanesById],
  );
  // The AGENTS donut is a census: hosted agents only, never an `error` or
  // `stopped` row left behind by one that died.
  const hostedAgents = useMemo(
    () => agents.filter((agent) => isClaimedLiveStatus(agent.status)),
    [agents],
  );
  const [hover, setHover] = useState<HoverState | null>(null);
  // The ring marks the issue of the open drawer; an orb has its ID in capitals.
  const drawerIssueId = useDashboardStore((state) => state.drawer.issueId)?.toUpperCase() ?? null;
  useConfluenceChoreography(orbs, hookStream.entries, effectsRef);
  useSweepChoreography(effectsRef);

  useEffect(() => {
    window.__orbs = orbs;
    return () => {
      if (window.__orbs === orbs) delete window.__orbs;
    };
  }, [orbs]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (useDashboardStore.getState().drawer.issueId) return; // the keys belong to the drawer over this page
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || hasModalOrTextFocus()) return;
      if (event.key === 'Escape' && helpOpen) {
        event.preventDefault();
        onHelpOpenChange(false);
      } else if (!singleKeysOn()) {
        return;
      } else if (event.key === 'h' || event.key === '?') {
        event.preventDefault();
        onHelpOpenChange(!helpOpen);
      } else if (event.key === 'f') {
        event.preventDefault();
        onToggleFullscreen();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [helpOpen, onHelpOpenChange, onToggleFullscreen]);

  useEffect(() => {
    let resizeTimer: number | undefined;
    const onFullscreenChange = () => {
      if (resizeTimer !== undefined) window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => effectsRef.current?.resize(), 120);
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => {
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      if (resizeTimer !== undefined) window.clearTimeout(resizeTimer);
    };
  }, []);

  return (
    <div className="confluence-root">
      <div className="confluence-main">
        <HookBus entries={hookStream.entries} />

        <section className={`confluence-stage ${hover ? 'orb-hover' : ''}`}>
          <RiverCanvas
            ref={effectsRef}
            orbs={orbs}
            hookStream={hookStream}
            selectedId={drawerIssueId}
            conversations={meta.conversations}
            mergeQueue={meta.mergeQ}
            parkedTotal={meta.parkedTotal}
            flywheelLive={meta.flywheelLive === true}
            sequencerLive={(meta.roleCounts.sequencer ?? 0) > 0}
            onHover={(orb, point) => setHover(orb && point ? { orb, ...point } : null)}
            onSelect={(orb) => { if (orb) void openIssueFromGodView(orb.id); }}
          />

          {hover && (
            <OrbTooltip
              orb={hover.orb}
              anchor={hover}
              hookRate={hookStream.entries.filter((entry) => entry.issueId === hover.orb.id).length}
              eventsFired={hookStream.entries.filter((entry) => entry.issueId === hover.orb.id).length}
            />
          )}

          <div className="confluence-tag">PIPELINE FLOW · <b>{STAGES.join(' → ')}</b> · frost = stale · shelf = paused / yielded</div>
          <div className="confluence-hint"><b>h / ?</b> field guide · <b>hover</b> orb · <b>click</b> issue drawer · <b>f</b> fullscreen</div>
        </section>

        <GodViewSidebar
          agents={hostedAgents}
          velocity={meta.velocity}
          onIssueHover={(issueId) => effectsRef.current?.emitRing(issueId, '#ffffff')}
          onIssueSelect={(issueId) => void openIssueFromGodView(issueId)}
        />
      </div>

      <BottomStrip entries={hookStream.entries} roleCounts={meta.roleCounts} />

      {helpOpen && (
        <ConfluenceHelp
          eventsPerMin={hookStream.eventsPerMin}
          onClose={() => onHelpOpenChange(false)}
        />
      )}
      <div className="confluence-crt" aria-hidden="true" />
      <div className="confluence-vignette" aria-hidden="true" />
    </div>
  );
}
