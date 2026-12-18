import { describe, expect, it } from 'vitest';
import { ROUTE_KINDS } from '../../../packages/contracts/src/machines.js';
import {
  TELEMETRY_EVENT_NAMES,
  TELEMETRY_PROPERTY_DOMAINS,
  bucketIssueCount,
  bucketLoadWaitMs,
  bucketRelayBytes,
  type TelemetryEventName,
  type TelemetryEventProperties,
} from '../../../packages/contracts/src/telemetry.js';
import { TELEMETRY_CLI_VERBS as BARREL_TELEMETRY_CLI_VERBS } from '@overdeck/contracts';
import {
  TELEMETRY_CLI_VERBS,
  TELEMETRY_DURATION_BUCKETS,
} from '@overdeck/contracts/telemetry-cli-verbs';

type Values<T> = T extends unknown ? T[keyof T] : never;
type EventPropertyValues = Values<TelemetryEventProperties[keyof TelemetryEventProperties]>;
type MissingEventProperties = Exclude<TelemetryEventName, keyof TelemetryEventProperties>;
type ExtraEventProperties = Exclude<keyof TelemetryEventProperties, TelemetryEventName>;
type PropertyMapIsExact = [MissingEventProperties, ExtraEventProperties] extends [never, never] ? true : false;
type PropertyValuesAreRestricted =
  string extends Extract<EventPropertyValues, string> ? false
    : number extends Extract<EventPropertyValues, number> ? false
      : true;

const PROPERTY_MAP_IS_EXACT: PropertyMapIsExact = true;
const PROPERTY_VALUES_ARE_RESTRICTED: PropertyValuesAreRestricted = true;

const EXPECTED_EVENTS = [
  'dashboard_tab_viewed',
  'agent_spawned',
  'project_created',
  'issue_merged',
  'force_merge_triggered',
  'issue_closed_out',
  'bulk_close_out_initiated',
  'auto_merge_toggled',
  'conversation_forked',
  'plan_approved',
  'plan_changes_requested',
  'agent_question_answered',
  'server_boot',
  'cli_command_run',
  'pipeline_stage_changed',
  'github_quota_sample',
  'github_rate_limited',
  'instance_heartbeat',
  'machine_link_started',
  'machine_link_approved',
  'machine_link_failed',
  'phone_paired',
  'phone_removed',
  'anywhere_channel_opened',
  'relay_usage_sampled',
  'mcp_session_seen',
  'mcp_tool_called',
  'client_request_failed',
  'phone_link_state',
  'phone_channel_open',
  'phone_snapshot_loaded',
] as const satisfies readonly TelemetryEventName[];

describe('telemetry event schema', () => {
  it('exports all thirty-one telemetry event names', () => {
    expect(TELEMETRY_EVENT_NAMES).toEqual(EXPECTED_EVENTS);
  });

  it('maps every event to properties without broad string or number values', () => {
    expect(PROPERTY_MAP_IS_EXACT).toBe(true);
    expect(PROPERTY_VALUES_ARE_RESTRICTED).toBe(true);
  });

  it('buckets relayed bytes in decimal megabytes', () => {
    expect(bucketRelayBytes(0)).toBe('under_1mb');
    expect(bucketRelayBytes(999_999)).toBe('under_1mb');
    expect(bucketRelayBytes(1_000_000)).toBe('1mb-9mb');
    expect(bucketRelayBytes(9_999_999)).toBe('1mb-9mb');
    expect(bucketRelayBytes(10_000_000)).toBe('10mb-99mb');
    expect(bucketRelayBytes(999_999_999)).toBe('100mb-999mb');
    expect(bucketRelayBytes(1_000_000_000)).toBe('1gb+');
  });

  it('lists every route kind, plus the stored probe phase, as a channel route', () => {
    const channelRoutes: readonly string[] = TELEMETRY_PROPERTY_DOMAINS.channel_route;
    for (const kind of ROUTE_KINDS) expect(channelRoutes).toContain(kind);
    expect(channelRoutes).toContain('stored');
  });

  it('serves the CLI verbs and duration buckets from the Effect-free subpath unchanged (PAN-6443)', () => {
    expect(TELEMETRY_CLI_VERBS).toEqual(BARREL_TELEMETRY_CLI_VERBS);
    expect(TELEMETRY_DURATION_BUCKETS).toEqual(TELEMETRY_PROPERTY_DOMAINS.duration_bucket);
  });

  it('restricts install_kind to the four recognized install kinds', () => {
    expect(TELEMETRY_PROPERTY_DOMAINS.install_kind).toEqual(['user', 'remote_vm', 'dev_checkout', 'container']);
  });

  it('buckets issue counts', () => {
    expect(bucketIssueCount(0)).toBe('0');
    expect(bucketIssueCount(1)).toBe('1-9');
    expect(bucketIssueCount(9)).toBe('1-9');
    expect(bucketIssueCount(10)).toBe('10-99');
    expect(bucketIssueCount(99)).toBe('10-99');
    expect(bucketIssueCount(100)).toBe('100-999');
    expect(bucketIssueCount(999)).toBe('100-999');
    expect(bucketIssueCount(1000)).toBe('1000+');
    expect(bucketIssueCount(5432)).toBe('1000+');
  });

  it('buckets load wait milliseconds', () => {
    expect(bucketLoadWaitMs(0)).toBe('under_1s');
    expect(bucketLoadWaitMs(999)).toBe('under_1s');
    expect(bucketLoadWaitMs(1000)).toBe('1s-4s');
    expect(bucketLoadWaitMs(4999)).toBe('1s-4s');
    expect(bucketLoadWaitMs(5000)).toBe('5s-9s');
    expect(bucketLoadWaitMs(9999)).toBe('5s-9s');
    expect(bucketLoadWaitMs(10000)).toBe('10s-19s');
    expect(bucketLoadWaitMs(19999)).toBe('10s-19s');
    expect(bucketLoadWaitMs(20000)).toBe('20s-59s');
    expect(bucketLoadWaitMs(59999)).toBe('20s-59s');
    expect(bucketLoadWaitMs(60000)).toBe('60s+');
  });
});
