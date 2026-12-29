import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * PAN-7805: what the real posthog-js sends with our settings. `sanitizePostHogEvent` takes out the
 * private keys it knows, so a key that a new SDK version adds gets through. This test fails on
 * every new key: a private one (address, title, name, click id, cookie) goes into the sanitizer, a
 * harmless one into the list below.
 */
/** Written with posthog-js 1.434.13. */
const COMMON_KEYS = [
  '$browser', '$browser_language', '$browser_language_prefix', '$browser_version', '$config_defaults',
  '$configured_session_timeout_ms', '$device_id', '$device_type', '$host', '$initialization_time', '$insert_id',
  '$is_identified', '$lib', '$lib_custom_api_host', '$lib_rate_limit_remaining_tokens', '$lib_version', '$os',
  '$pageview_id', '$process_person_profile', '$raw_user_agent', '$recording_status', '$screen_height',
  '$screen_width', '$sdk_debug_extensions_init_method', '$sdk_debug_extensions_init_time_ms',
  '$sdk_debug_retry_queue_size', '$sdk_dist_channel', '$session_id', '$time', '$timezone', '$timezone_offset',
  '$viewport_height', '$viewport_width', '$window_id', 'build_commit', 'client', 'distinct_id', 'install_id',
  'install_kind', 'operatorHash', 'platform', 'token',
];
const KEYS: Record<string, string[]> = {
  $pageview: ['tab', '$prev_pageview_id', '$prev_pageview_duration'],
  project_created: ['mode'],
  $exception: ['$exception_level', '$exception_list', 'action'],
};

const PRIVATE = 'private-value';
const CLICK_IDS = ['gclid', 'fbclid', 'msclkid', 'ttclid', 'twclid', 'li_fat_id', 'oppref', 'bfcid'];

interface Sent {
  readonly event: string;
  readonly properties: Record<string, unknown>;
}

describe('the events of the real posthog-js', () => {
  const sent: Sent[] = [];
  let reset: () => void;

  beforeAll(async () => {
    vi.stubEnv('MODE', 'production');
    // The SDK keeps the network functions it finds when it is imported, and drops the events of a
    // browser that a program drives, which is what happy-dom says it is.
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
    vi.stubGlobal('XMLHttpRequest', undefined);
    Object.defineProperty(navigator, 'webdriver', { configurable: true, value: false });
    const query = [...CLICK_IDS, 'utm_source', 'utm_campaign'].map((key) => `${key}=${PRIVATE}`).join('&');
    window.history.replaceState(null, '', `/projects/${PRIVATE}?${query}`);
    document.title = `PAN-1 ${PRIVATE}`;
    Object.defineProperty(document, 'referrer', { configurable: true, value: `https://${PRIVATE}.example.com/from` });
    const { default: posthog } = await import('posthog-js');
    const { capture, captureException, capturePageview, initTelemetryFromConfig } = await import('../telemetry');
    reset = () => posthog.reset();
    initTelemetryFromConfig(
      { enabled: true, effectiveEnabled: true, installId: 'install', installKind: 'npm' as never, buildCommit: 'abc', operatorHash: '0123456789abcdef' },
      { client: 'desktop', platform: 'web', posthogKey: 'phc_test', posthogHost: 'https://posthog.invalid' },
    );
    posthog.on('eventCaptured', (data: Sent) => sent.push(data));
    capturePageview('home' as never);
    capturePageview('agents' as never); // the second one also names the page before it
    capture('project_created', { mode: 'new' });
    captureException(new Error(PRIVATE), { action: 'merge' });
  });

  afterAll(() => {
    reset();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('were all sent', () => {
    expect(sent.map((entry) => entry.event)).toEqual(['$pageview', '$pageview', 'project_created', '$exception']);
  });

  it.each(Object.keys(KEYS))('%s holds only known keys', (event) => {
    const known = [...COMMON_KEYS, ...KEYS[event]!];
    const keys = sent.filter((entry) => entry.event === event).flatMap((entry) => Object.keys(entry.properties));
    expect(keys.filter((key) => !known.includes(key))).toEqual([]);
  });

  it('hold nothing of the address, the title, the referrer or an ad click', () => {
    expect(JSON.stringify(sent)).not.toContain(PRIVATE);
  });
});
