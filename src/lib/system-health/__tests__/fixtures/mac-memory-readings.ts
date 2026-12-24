/**
 * PAN-7076: memory counters recorded on real Macs, copied from public
 * repositories (`source`: repository@commit path). `vmStatOutput()` prints them
 * the way Apple's vm_stat does (system_cmds `vm_stat.c`, `snapshot()`),
 * without the lines no reader uses.
 */
export interface MacMemoryReading {
  name: string;
  source: string;
  totalGb: number;
  /** False when the recording does not state its RAM size; the page counts then fit only this one. */
  totalRecorded: boolean;
  pageSize: 4096 | 16384;
  free: number;
  active: number;
  inactive: number;
  speculative: number;
  wired: number;
  purgeable: number;
  fileBacked: number;
  anonymous: number;
  compressor: number;
  swapins: number;
  swapouts: number;
  /** `memory_pressure -Q`, or the `kern.memorystatus_level` it prints; null when not recorded. */
  freePercent: number | null;
  /** `kern.memorystatus_vm_pressure_level`: 1 normal, 2 warn, 4 critical; null when not recorded. */
  pressureLevel: 1 | 2 | 4 | null;
}

const KOLOBOK = 'ganqqwerty/jp-ru-kolobok-dictionary@b8a1b575 reports/luna_performance/online';
const GOAT = 'goat-si/goat@f583d51b crates/goat2-fleet/src/memory/fixtures';

export const MAC_48_COMFORTABLE: MacMemoryReading = {
  name: '48 GB, comfortable, 26 GB file cache', source: `${KOLOBOK}/run51-c100-7.json`,
  totalGb: 48, totalRecorded: true, pageSize: 16384,
  free: 9006, active: 1030487, inactive: 1071438, speculative: 476294, wired: 273788, purgeable: 28256,
  fileBacked: 1706985, anonymous: 871234, compressor: 220675, swapins: 14972, swapouts: 69844,
  freePercent: 83, pressureLevel: null,
};

export const MAC_48_WORKING: MacMemoryReading = {
  name: '48 GB, many apps open', source: 'IFAKA/local-agentic-dev@d1c79074 docs/local-ai-workstation/results/memory-usage-20260713T130057Z.md',
  totalGb: 48, totalRecorded: true, pageSize: 16384,
  free: 13525, active: 1196437, inactive: 1195812, speculative: 1308, wired: 192023, purgeable: 13618,
  fileBacked: 635250, anonymous: 1758307, compressor: 491129, swapins: 1417824, swapouts: 2827857,
  freePercent: 77, pressureLevel: null,
};

export const MAC_48_COMPRESSING: MacMemoryReading = {
  name: '48 GB, busy, 17 GB in the compressor, no swap', source: `${KOLOBOK}/run46-online-dry-v4.json`,
  totalGb: 48, totalRecorded: true, pageSize: 16384,
  free: 3800, active: 796251, inactive: 788144, speculative: 6994, wired: 346962, purgeable: 8816,
  fileBacked: 471788, anonymous: 1119601, compressor: 1141150, swapins: 0, swapouts: 0,
  freePercent: 51, pressureLevel: null,
};

export const MAC_48_SWAPPING: MacMemoryReading = {
  name: '48 GB, busy, 8.3 GB of swap used', source: `${KOLOBOK}/wadoku-r2-dry-1.json`,
  totalGb: 48, totalRecorded: true, pageSize: 16384,
  free: 12687, active: 844420, inactive: 827878, speculative: 17918, wired: 364250, purgeable: 25316,
  fileBacked: 405608, anonymous: 1284608, compressor: 1016652, swapins: 5005703, swapouts: 7328373,
  freePercent: 55, pressureLevel: null,
};

export const MAC_32_FILE_CACHE: MacMemoryReading = {
  name: '32 GB, idle, 17 GB file cache', source: `${GOAT}/macos-idle-big-cache.txt`,
  totalGb: 32, totalRecorded: true, pageSize: 16384,
  free: 5173, active: 166135, inactive: 1464978, speculative: 23, wired: 320410, purgeable: 246,
  fileBacked: 1133203, anonymous: 497933, compressor: 106966, swapins: 30020028, swapouts: 35162559,
  freePercent: 79, pressureLevel: 1,
};

export const MAC_32_WARN: MacMemoryReading = {
  name: '32 GB, nearly full, macOS level warn', source: `${GOAT}/macos-warn.txt`,
  totalGb: 32, totalRecorded: true, pageSize: 16384,
  free: 8896, active: 432046, inactive: 430656, speculative: 47, wired: 314864, purgeable: 26,
  fileBacked: 163166, anonymous: 699583, compressor: 877176, swapins: 30107635, swapouts: 38750278,
  freePercent: null, pressureLevel: 2,
};

export const MAC_32_CRITICAL: MacMemoryReading = {
  name: '32 GB, full, 47 GB of swap used, macOS level critical', source: `${GOAT}/macos-heavy-swap.txt`,
  totalGb: 32, totalRecorded: true, pageSize: 16384,
  free: 52781, active: 188838, inactive: 187844, speculative: 59, wired: 328689, purgeable: 26,
  fileBacked: 157085, anonymous: 219656, compressor: 1305474, swapins: 30071732, swapouts: 38272047,
  freePercent: 20, pressureLevel: 4,
};

export const MAC_16_COMFORTABLE: MacMemoryReading = {
  name: '16 GB, light use, no swap', source: 'evermake/iu_os@07c08608 week08/ex1.txt',
  totalGb: 16, totalRecorded: false, pageSize: 16384,
  free: 10459, active: 433763, inactive: 432533, speculative: 534, wired: 106244, purgeable: 33521,
  fileBacked: 248200, anonymous: 618630, compressor: 29112, swapins: 0, swapouts: 0,
  freePercent: null, pressureLevel: null,
};

export const MAC_16_ROOMY: MacMemoryReading = {
  name: '16 GB, 8 GB wired by one tool, little else', source: 'he-be/tsugumi@fa611a90 bench/m6/results/2026-09-24-Mac18-5-b1-host/run-2.pre.txt',
  totalGb: 16, totalRecorded: true, pageSize: 16384,
  free: 121443, active: 222172, inactive: 130646, speculative: 136, wired: 523203, purgeable: 2,
  fileBacked: 342049, anonymous: 10905, compressor: 13468, swapins: 0, swapouts: 0,
  freePercent: 42, pressureLevel: null,
};

export const MAC_16_WORKING: MacMemoryReading = {
  name: '16 GB, in use, no swap', source: 'sushiyoshi/gl-ckks-nn-study@532eaeac results/report_inputs/environment.txt',
  totalGb: 16, totalRecorded: false, pageSize: 16384,
  free: 7607, active: 329900, inactive: 318150, speculative: 12010, wired: 142102, purgeable: 8868,
  fileBacked: 239614, anonymous: 420446, compressor: 186122, swapins: 0, swapouts: 0,
  freePercent: null, pressureLevel: null,
};

export const MAC_16_ONE_BIG_APP: MacMemoryReading = {
  name: '16 GB, one 10 GB app, hardly any compression', source: 'he-be/tsugumi@fa611a90 bench/qfn/results/2026-09-26-pair-q6-k48/b2-r3.pre.m6.txt',
  totalGb: 16, totalRecorded: false, pageSize: 16384,
  free: 42727, active: 662371, inactive: 88511, speculative: 371, wired: 169850, purgeable: 49,
  fileBacked: 86387, anonymous: 664866, compressor: 47249, swapins: 519329, swapouts: 572825,
  freePercent: 76, pressureLevel: null,
};

export const MAC_16_BUSY: MacMemoryReading = {
  name: '16 GB, busy, 6.7 GB in the compressor', source: 'whanyu1212/gem-dota pull request 173',
  totalGb: 16, totalRecorded: true, pageSize: 16384,
  free: 4229, active: 186123, inactive: 184925, speculative: 681, wired: 198107, purgeable: 24,
  fileBacked: 133056, anonymous: 238673, compressor: 436782, swapins: 4693446, swapouts: 6168528,
  freePercent: 37, pressureLevel: null,
};

export const MAC_16_NEARLY_FULL: MacMemoryReading = {
  name: '16 GB, nearly full, 8 GB in the compressor', source: 'Errr0rr404/usage-monitor lib/fixtures/macos-mini.txt',
  totalGb: 16, totalRecorded: true, pageSize: 16384,
  free: 8970, active: 107289, inactive: 104720, speculative: 1492, wired: 265727, purgeable: 0,
  fileBacked: 67223, anonymous: 146278, compressor: 522818, swapins: 334308257, swapouts: 344826696,
  freePercent: null, pressureLevel: null,
};

/** Intel. The recording's Activity Monitor shows Memory Used 17.39 GB and Cached Files 5.74 GB. */
export const MAC_32_INTEL: MacMemoryReading = {
  name: '32 GB Intel, comfortable', source: 'puppetlabs/facter-ng pull request 229',
  totalGb: 32, totalRecorded: true, pageSize: 4096,
  free: 2350636, active: 2134197, inactive: 1245037, speculative: 977323, wired: 952429, purgeable: 181497,
  fileBacked: 1348187, anonymous: 3008370, compressor: 728088, swapins: 10393847, swapouts: 10927652,
  freePercent: null, pressureLevel: null,
};

export const MAC_READINGS: readonly MacMemoryReading[] = [
  MAC_48_COMFORTABLE, MAC_48_WORKING, MAC_48_COMPRESSING, MAC_48_SWAPPING,
  MAC_32_FILE_CACHE, MAC_32_INTEL, MAC_32_WARN, MAC_32_CRITICAL,
  MAC_16_ROOMY, MAC_16_COMFORTABLE, MAC_16_WORKING, MAC_16_ONE_BIG_APP, MAC_16_BUSY, MAC_16_NEARLY_FULL,
];

export function vmStatOutput(reading: MacMemoryReading): string {
  const line = (label: string, value: number) => `${label.padEnd(35)} ${String(value).padStart(16)}.`;
  return [
    `Mach Virtual Memory Statistics: (page size of ${reading.pageSize} bytes)`,
    line('Pages free:', reading.free),
    line('Pages active:', reading.active),
    line('Pages inactive:', reading.inactive),
    line('Pages speculative:', reading.speculative),
    line('Pages wired down:', reading.wired),
    line('Pages purgeable:', reading.purgeable),
    line('File-backed pages:', reading.fileBacked),
    line('Anonymous pages:', reading.anonymous),
    line('Pages occupied by compressor:', reading.compressor),
    line('Swapins:', reading.swapins),
    line('Swapouts:', reading.swapouts),
    '',
  ].join('\n');
}
