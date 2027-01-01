/**
 * The phone screens for the current machine (PAN-4837 FR-8, D-9). `MobileApp` runs unchanged; the
 * channel shims carry its requests. The query client mirrors the frontend's `main.tsx` options. The
 * frontend's boot-time settings and theme reconciles are not run: they read admin routes (PAN-4835
 * H-4). Telemetry boots from the phone-readable client config instead (PAN-5100).
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Component, useEffect, useMemo, useState, type ReactNode } from 'react';

import { ImageLightboxHost } from '../../../../src/dashboard/frontend/src/components/chat/ImageLightbox';
import { NeedsYouSync } from '../../../../src/dashboard/frontend/src/components/NeedsYouSync';
import { PageStatusSync } from '../../../../src/dashboard/frontend/src/components/PageStatusSync';
import { ProjectOpenSync } from '../../../../src/dashboard/frontend/src/components/ProjectOpenSync';
import { DialogProvider } from '../../../../src/dashboard/frontend/src/components/DialogProvider';
import MobileApp from '../../../../src/dashboard/frontend/src/components/mobile/MobileApp';
import { SkillsPanelHost } from '../../../../src/dashboard/frontend/src/components/skills/SkillsPanel';
import { beginFirstAnswers } from '../../../../src/dashboard/frontend/src/lib/needsYouPush';
import { installQueryRecovery } from '../../../../src/dashboard/frontend/src/lib/queryRecovery';
import { captureException } from '../../../../src/dashboard/frontend/src/lib/telemetry';
import { createPhoneCapabilities } from './phoneCapabilities';
import { currentMachineId } from './store';
import { bootPhoneTelemetry } from './telemetry';
import { UpdatingBanner } from './UpdatingBanner';

/**
 * PAN-5100 WI-7: a crash inside `MobileApp` captures `$exception` and shows a
 * manual-reload fallback. Not `RootErrorBoundary` from `recovery.tsx`: that
 * one polls the machine and reloads on module errors, which the phone does
 * not want.
 */
export class PhoneErrorBoundary extends Component<{ children: ReactNode; onCrash?: () => void }, { hasError: boolean }> {
  state = { hasError: false };

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }

  componentDidCatch(error: unknown): void {
    try {
      captureException(error, { action: 'frontend_unhandled_error', trigger: 'root_error_boundary' });
    } catch {
      // Telemetry must never break the fallback.
    }
    this.props.onCrash?.();
  }

  render(): ReactNode {
    if (!this.state.hasError) return this.props.children;
    return (
      <div className="flex min-h-full flex-col items-center justify-center gap-3 p-6 text-center">
        <p className="text-sm text-muted-foreground">Something went wrong on this screen.</p>
        <button
          type="button"
          onClick={() => location.reload()}
          className="min-h-touch rounded-sm border border-border px-3 text-sm font-medium text-foreground"
        >
          Reload
        </button>
      </div>
    );
  }
}

function isNetworkError(error: unknown): boolean {
  if (!(error instanceof TypeError)) return false;
  const msg = error.message.toLowerCase();
  return msg.includes('failed to fetch') || msg.includes('networkerror') || msg.includes('network request failed');
}

function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        refetchInterval: 60_000,
        staleTime: 30_000,
        refetchIntervalInBackground: false,
        retry: (failureCount, error) => isNetworkError(error) && failureCount < 3,
      },
      mutations: {
        retry: (failureCount, error) => isNetworkError(error) && failureCount < 3,
        retryDelay: (attemptIndex) => Math.min(1000 * 2 ** attemptIndex, 8000),
      },
    },
  });
}

interface MachineViewProps {
  label: string;
  /** The header control: back to the machine list. */
  onMachines(): void;
  /** PAN-7826: the app's settings screen. */
  onSettings(): void;
  /** PAN-7943: the fallback with Reload is on the screen, so the launch screen must not cover it. */
  onCrash?(): void;
  /** PAN-6644 WI-7: an in-flow connection notice, passed through to MobileApp. */
  notice?: ReactNode;
}

export function MachineView({ label, onMachines, onSettings, onCrash, notice }: MachineViewProps) {
  const [queryClient] = useState(() => {
    // PAN-7795: before the first paint, which would else show a half-read number.
    beginFirstAnswers();
    return createQueryClient();
  });
  // PAN-6051 D-13: the machine's label and the native functions the shared /m screens use.
  const capabilities = useMemo(() => createPhoneCapabilities(label, currentMachineId() ?? label, { openSettings: onSettings, openMachines: onMachines }), [label, onSettings, onMachines]);
  useEffect(() => installQueryRecovery(queryClient), [queryClient]);
  useEffect(() => {
    const id = currentMachineId();
    if (!id) return;
    let off = () => {};
    void bootPhoneTelemetry({ environmentId: id }).then((unsubscribe) => {
      off = unsubscribe;
    });
    return () => off();
  }, []);

  return (
    <QueryClientProvider client={queryClient}>
      <DialogProvider>
        <PhoneErrorBoundary onCrash={onCrash}>
          <MobileApp
            capabilities={capabilities}
            connectionNotice={notice}
            headerSlot={
              <button type="button" onClick={onMachines} className="flex min-h-touch min-w-0 items-center gap-1 px-2 text-sm font-medium text-foreground">
                <span className="truncate">{label}</span> ▾
              </button>
            }
          />
        </PhoneErrorBoundary>
        {/* PAN-7177: a machine without the combined read answers 404, and its feeds are polled as before. */}
        <NeedsYouSync />
        <PageStatusSync />
        <ProjectOpenSync />
        <ImageLightboxHost />
        <SkillsPanelHost />
        <UpdatingBanner />
      </DialogProvider>
    </QueryClientProvider>
  );
}
