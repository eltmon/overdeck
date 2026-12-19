/**
 * The timelapse Color by choices, shared by the pane (TimelapseView) and the
 * Shared Sessions viewer (SharedTimelapseView, PAN-6708) without importing
 * the player into the viewer's bundle.
 */
export const COLOR_BY_OPTIONS = [
  { key: 'extension', label: 'Extension' },
  { key: 'agent', label: 'Agent' },
  { key: 'model', label: 'Model' },
  { key: 'harness', label: 'Harness' },
  { key: 'issue', label: 'Issue' },
] as const

export type ColorByKey = (typeof COLOR_BY_OPTIONS)[number]['key']
