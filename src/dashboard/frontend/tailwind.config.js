import plugin from 'tailwindcss/plugin';

const colors = {
  // ─── Semantic tokens ───
  background: 'var(--background)',
  foreground: 'var(--foreground)',
  card: {
    DEFAULT: 'var(--card)',
    foreground: 'var(--card-foreground)',
  },
  popover: {
    DEFAULT: 'var(--popover)',
    foreground: 'var(--popover-foreground)',
  },
  primary: {
    DEFAULT: 'var(--primary)',
    foreground: 'var(--primary-foreground)',
  },
  secondary: {
    DEFAULT: 'var(--secondary)',
    foreground: 'var(--secondary-foreground)',
  },
  muted: {
    DEFAULT: 'var(--muted)',
    foreground: 'var(--muted-foreground)',
  },
  accent: {
    DEFAULT: 'var(--accent)',
    foreground: 'var(--accent-foreground)',
  },
  destructive: {
    DEFAULT: 'var(--destructive)',
    foreground: 'var(--destructive-foreground)',
  },
  border: 'var(--border)',
  input: 'var(--input)',
  'field-border': 'var(--field-border)',
  ring: 'var(--ring)',
  // ─── Signal colors ───
  info: {
    DEFAULT: 'var(--info)',
    foreground: 'var(--info-foreground)',
  },
  success: {
    DEFAULT: 'var(--success)',
    foreground: 'var(--success-foreground)',
  },
  warning: {
    DEFAULT: 'var(--warning)',
    foreground: 'var(--warning-foreground)',
  },
  'signal-review': {
    DEFAULT: 'var(--signal-review)',
    foreground: 'var(--signal-review-foreground)',
  },
  'signal-cost': {
    DEFAULT: 'var(--signal-cost)',
    foreground: 'var(--signal-cost-foreground)',
  },
  // PAN-3706 F-8/F-5 — new tokens that need a Tailwind color entry so
  // components can actually reach them (text-primary-ink,
  // text-body-foreground, text-faint-foreground, bg-wash, ...).
  'primary-ink': 'var(--primary-ink)',
  'body-foreground': 'var(--body-foreground)',
  'faint-foreground': 'var(--faint-foreground)',
  wash: 'var(--wash)',
  // PAN-7134 — header, navigation surface and "a machine is working".
  chrome: 'var(--chrome)',
  'chrome-border': 'var(--chrome-border)',
  'chrome-field': 'var(--chrome-field)',
  'chrome-phone': 'var(--chrome-phone)',
  nav: 'var(--nav)',
  activity: 'var(--activity)',
  // PAN-7942 — phone aliases (components/mobile/phoneTokens.css). The fallback is the
  // desktop's token: the desktop shows a few phone components without that sheet.
  'phone-action': 'var(--phone-action, var(--primary))',
  'phone-action-pressed': 'var(--phone-action-pressed, var(--primary))',
  'phone-action-ink': 'var(--phone-action-ink, var(--primary-foreground))',
  'phone-danger': 'var(--phone-danger, var(--destructive-foreground))',
  'overlay-scrim': 'var(--overlay-scrim)',
};

// PAN-8555 — Tailwind cannot put an opacity on a plain var(), so `border-border/70` made no CSS and the
// line took Tailwind's light grey. A line color is therefore a function: faded with an opacity, and the
// same var() as before without one. Not for text or fills: docs/ACCESSIBILITY.md, "Colors that can be read".
const fadable = (color) => (typeof color === 'string'
  ? ({ opacityValue }) => (opacityValue === undefined || opacityValue.startsWith('var(')
    ? color
    : `color-mix(in srgb, ${color} calc(${opacityValue} * 100%), transparent)`)
  : Object.fromEntries(Object.entries(color).map(([shade, value]) => [shade, fadable(value)])));

/** @type {import('tailwindcss').Config} */
export default {
  darkMode: 'class',
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  // display-xl is authored in src/index.css's `@layer components` but has no
  // call site yet: it is the HERO tier (clamp(3rem, 7vw, 4.5rem)), and its
  // intended surface — the New Workspace page's chromeless title input — does
  // not exist until PAN-3411. It was briefly adopted on KnowledgePage's h1 to
  // satisfy a "must have one call site" criterion and reverted: a 68px title
  // beside a 20px icon reads as a hero screen on a content page. Do not force
  // an adoption; wait for the surface. Without a safelist entry Tailwind's
  // content-based purge drops it since no scanned file contains the token.
  // (display-lg and eyebrow are no longer listed — both now have real call
  // sites, AppearanceSection.tsx and MetricTile.tsx respectively, so the
  // content scan finds them.)
  // chip/chip-dashed/chip-selected/soft-card/soft-card-bordered/large-cta/
  // keycap/dot-metadata (PAN-3706 F-11) and shadow-floating/shadow-overlay
  // (PAN-3706 F-4) are the same situation: authored, not yet consumed.
  // shadow-card is already referenced (HomeSection.tsx) so it would
  // survive the scan on its own, but it's listed too for clarity/parity with
  // its shadow-floating/shadow-overlay siblings.
  safelist: [
    'display-xl',
    'chip',
    'chip-dashed',
    'chip-selected',
    'soft-card',
    'soft-card-bordered',
    'large-cta',
    'keycap',
    'dot-metadata',
    'shadow-card',
    'shadow-floating',
    'shadow-overlay',
  ],
  theme: {
    extend: {
      colors,
      // Dividers take the border colors.
      borderColor: fadable(colors),
      // Alerts use /32, which is not in Tailwind's scale.
      opacity: { 32: '0.32' },
      // PAN-8430 — a signal color is a fill and too faint as text, so `text-success` and its like
      // (also `hover:` and `group-hover:`) draw the text shade. `bg-*` and `border-*` keep the fill.
      // Each needs `foreground` too, or `text-primary-foreground` is not generated.
      // --primary is a fill and misses 3 to 1 on some surfaces; --ring is measured (PAN-8430).
      ringColor: { primary: { DEFAULT: 'var(--ring)', foreground: 'var(--primary-foreground)' } },
      outlineColor: { ...fadable(colors), primary: fadable({ DEFAULT: 'var(--ring)', foreground: 'var(--primary-foreground)' }) },
      textColor: {
        // A page without the dashboard's index.css may have no --primary-ink.
        primary: { DEFAULT: 'var(--primary-ink, var(--primary))', foreground: 'var(--primary-foreground)' },
        ...Object.fromEntries(['success', 'warning', 'destructive', 'info', 'signal-review', 'signal-cost'].map((name) => [
          name, { DEFAULT: `var(--${name}-foreground)`, foreground: `var(--${name}-foreground)` },
        ])),
        activity: 'var(--state-live-foreground)',
      },
      spacing: {
        // PAN-7942 — the smallest tap target: 48 px on the phone, 44 px where the desktop reuses a phone component.
        touch: 'var(--phone-target, 2.75rem)',
      },
      fontFamily: {
        display: ['var(--font-display)', 'system-ui', 'sans-serif'],
        body: ['var(--font-sans)', 'system-ui', 'sans-serif'],
        mono: ['var(--font-mono)', '"SF Mono"', '"SFMono-Regular"', 'Consolas', '"Liberation Mono"', 'monospace'],
        // PAN-3706 F-10 — chrome/UI monospace role, split out from `mono`
        // (reserved for code/terminal output). Fallback stack mirrors the
        // `mono` entry's own convention: repeat the CSS variable's Ledger
        // fallback stack so the generated class still degrades sanely if
        // the custom property is ever unavailable.
        'mono-ui': ['var(--font-mono-ui)', '"SF Mono"', '"SFMono-Regular"', 'Consolas', '"Liberation Mono"', 'monospace'],
      },
      borderRadius: {
        sm: 'calc(var(--radius) - 4px)',
        md: 'calc(var(--radius) - 2px)',
        lg: 'var(--radius)',
        xl: 'calc(var(--radius) + 4px)',
        '2xl': 'calc(var(--radius) + 8px)',
        '3xl': 'calc(var(--radius) + 12px)',
        '4xl': 'calc(var(--radius) + 16px)',
      },
      // PAN-3706 F-4 — role-named, dark-mode-aware shadow scale. sm/md/lg/xl
      // override Tailwind's stock boxShadow keys (theme.extend deep-merges
      // per named key, same mechanism borderRadius above already relies on
      // to fully override Tailwind's stock radius scale); card/floating/
      // overlay are new keys. Every value is var(--shadow-*, <stock-or-new
      // literal fallback>) — same var()-with-literal-fallback shape
      // index.css already uses for --badge-radius. --shadow-* is always
      // defined (see index.css's :root and the four data-theme scopes), so
      // the fallback here is defense-in-depth, not the primary path.
      boxShadow: {
        sm: 'var(--shadow-sm, 0 1px 2px 0 rgb(0 0 0 / 0.05))',
        md: 'var(--shadow-md, 0 4px 6px -1px rgb(0 0 0 / 0.1), 0 2px 4px -2px rgb(0 0 0 / 0.1))',
        lg: 'var(--shadow-lg, 0 10px 15px -3px rgb(0 0 0 / 0.1), 0 4px 6px -4px rgb(0 0 0 / 0.1))',
        xl: 'var(--shadow-xl, 0 20px 25px -5px rgb(0 0 0 / 0.1), 0 8px 10px -6px rgb(0 0 0 / 0.1))',
        card: 'var(--shadow-card, 0 1px 1px rgba(0, 0, 0, 0.05))',
        floating: 'var(--shadow-floating, 0 4px 16px rgba(0, 0, 0, 0.12), 0 2px 6px rgba(0, 0, 0, 0.08))',
        overlay: 'var(--shadow-overlay, 0 16px 48px rgba(0, 0, 0, 0.18), 0 4px 12px rgba(0, 0, 0, 0.1))',
      },
      keyframes: {
        'fade-in': {
          '0%': { opacity: '0', transform: 'translateY(-10px)' },
          '100%': { opacity: '1', transform: 'translateY(0)' },
        },
        'slide-in-right': {
          '0%': { transform: 'translateX(100%)' },
          '100%': { transform: 'translateX(0)' },
        },
        'slide-out-right': {
          '0%': { transform: 'translateX(0)' },
          '100%': { transform: 'translateX(100%)' },
        },
        'slide-down-banner': {
          '0%': {
            maxHeight: '0',
            opacity: '0',
            paddingTop: '0',
            paddingBottom: '0',
            borderBottomWidth: '0',
          },
          '100%': {
            maxHeight: '4rem',
            opacity: '1',
            paddingTop: '0.75rem',
            paddingBottom: '0.75rem',
            borderBottomWidth: '2px',
          },
        },
      },
      animation: {
        'fade-in': 'fade-in 0.3s ease-out',
        'slide-in-right': 'slide-in-right 0.2s ease-out',
        'slide-out-right': 'slide-out-right 0.2s ease-in',
        'slide-down-banner': 'slide-down-banner 0.25s ease-out',
      },
    },
  },
  plugins: [
    require('@tailwindcss/typography'),
    require('@tailwindcss/container-queries'),
    // PAN-8265 — the issue scrolls as a whole: in every window below 640 px, and in a shell that followQuestionRoom
    // marks because a question leaves its tab too little room.
    plugin(({ addVariant }) => addVariant('whole-scroll', [
      '@media not all and (min-width: 640px)',
      '&:where([data-whole-scroll], [data-whole-scroll] *)',
    ])),
  ],
};
