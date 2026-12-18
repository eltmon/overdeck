/**
 * Theme tokens: colors and fonts the player reads, in priority order from
 * `options.theme`, then the host element's `--tl-*` CSS custom properties,
 * then DEFAULT_THEME (the token spend report's look).
 */

export interface ThemeTokens {
  background: string;
  text: string;
  mutedText: string;
  accent: string;
  edge: string;
  directory: string;
  fontFamily: string;
  monoFontFamily: string;
  /** Extension (lowercase, no dot) -> CSS color, overriding the hashed hue. */
  extensionColors: Record<string, string>;
}

export type ScalarThemeKey = Exclude<keyof ThemeTokens, 'extensionColors'>;

export const DEFAULT_THEME: ThemeTokens = {
  background: '#0a0a0f',
  text: '#e8e8f0',
  mutedText: '#8a8a9a',
  accent: '#6366f1',
  edge: 'rgba(232,232,240,0.18)',
  directory: '#8a8a9a',
  fontFamily: "'Inter', system-ui, sans-serif",
  monoFontFamily: "'JetBrains Mono', ui-monospace, monospace",
  extensionColors: {},
};

export const THEME_CSS_VARS: Record<ScalarThemeKey, string> = {
  background: '--tl-background',
  text: '--tl-text',
  mutedText: '--tl-muted-text',
  accent: '--tl-accent',
  edge: '--tl-edge',
  directory: '--tl-directory',
  fontFamily: '--tl-font-family',
  monoFontFamily: '--tl-mono-font-family',
};

const SCALAR_KEYS = Object.keys(THEME_CSS_VARS) as ScalarThemeKey[];

/** Merges options, then CSS variables (read through `readCssVar`; "" means unset), then defaults. */
export function resolveTheme(options: Partial<ThemeTokens> | undefined, readCssVar: (name: string) => string): ThemeTokens {
  const theme: ThemeTokens = { ...DEFAULT_THEME, extensionColors: { ...DEFAULT_THEME.extensionColors, ...options?.extensionColors } };
  for (const key of SCALAR_KEYS) {
    const fromOptions = options?.[key];
    if (fromOptions !== undefined && fromOptions !== '') {
      theme[key] = fromOptions;
      continue;
    }
    const fromCss = readCssVar(THEME_CSS_VARS[key]).trim();
    if (fromCss !== '') theme[key] = fromCss;
  }
  return theme;
}

/** RGBA, each 0..1, as WebGL wants it. */
export type Rgba = [number, number, number, number];

function channel(text: string, scale: number): number {
  const value = text.endsWith('%') ? (Number.parseFloat(text) / 100) * scale : Number.parseFloat(text);
  return Math.min(1, Math.max(0, value / scale));
}

/** Parses #rgb, #rgba, #rrggbb, #rrggbbaa, rgb() and rgba() (comma or space syntax). Returns null for anything else. */
export function parseColor(css: string): Rgba | null {
  const text = css.trim().toLowerCase();
  const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(text);
  if (hex) {
    let digits = hex[1];
    if (digits.length <= 4) digits = [...digits].map((d) => d + d).join('');
    const value = (i: number): number => Number.parseInt(digits.slice(i * 2, i * 2 + 2), 16) / 255;
    return [value(0), value(1), value(2), digits.length === 8 ? value(3) : 1];
  }
  const fn = /^rgba?\(\s*([^)]*)\)$/.exec(text);
  if (!fn) return null;
  const parts = fn[1].split(/\s*[,/]\s*|\s+/).filter((p) => p !== '');
  if (parts.length !== 3 && parts.length !== 4) return null;
  if (parts.some((p) => Number.isNaN(Number.parseFloat(p)))) return null;
  return [channel(parts[0], 255), channel(parts[1], 255), channel(parts[2], 255), parts.length === 4 ? channel(parts[3], 1) : 1];
}

/** parseColor with a fallback for unparseable input. */
export function parseColorOr(css: string, fallback: string): Rgba {
  return parseColor(css) ?? (parseColor(fallback) as Rgba);
}
