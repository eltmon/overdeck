require('@typescript-eslint/eslint-plugin');

let anyAllowlist = [];
try {
  anyAllowlist = require('./eslint-any-allowlist.json');
} catch {
  // The allowlist is generated in A1 WI-3; keep bootstrap lint config loadable.
}

let compilerAllowlist = [];
try {
  compilerAllowlist = require('./eslint-react-compiler-allowlist.json');
} catch {
  // PAN-4561: files that broke a compiler rule when the rules were turned on.
}

// PAN-4561: React Compiler rules (eslint-plugin-react-hooks 7) for dashboard
// frontend source. docs/DASHBOARD-ARCHITECTURE.md, React Compiler.
const REACT_COMPILER_RULES = {
  'react-hooks/rules-of-hooks': 'error',
  'react-hooks/static-components': 'error',
  'react-hooks/use-memo': 'error',
  'react-hooks/preserve-manual-memoization': 'error',
  'react-hooks/incompatible-library': 'error',
  'react-hooks/immutability': 'error',
  'react-hooks/globals': 'error',
  'react-hooks/refs': 'error',
  'react-hooks/set-state-in-effect': 'error',
  'react-hooks/error-boundaries': 'error',
  'react-hooks/purity': 'error',
  'react-hooks/set-state-in-render': 'error',
  'react-hooks/unsupported-syntax': 'error',
  'react-hooks/config': 'error',
  'react-hooks/gating': 'error',
};

// PAN-6010: reject ad-hoc money formatting outside the shared formatter.
const MONEY_FORMAT_MESSAGE =
  'Format money with formatCost/formatPrice/<Money> (frontend), formatDisplayCost (CLI) or formatUsd (logs) from the shared money formatter (PAN-6010).';
const MONEY_FORMAT_SELECTORS = [
  {
    selector: 'TemplateElement[tail=false][value.raw=/\\$$/]',
    message: MONEY_FORMAT_MESSAGE,
  },
  {
    selector: "BinaryExpression[operator='+'][left.type='Literal'][left.value=/\\$$/]",
    message: MONEY_FORMAT_MESSAGE,
  },
  {
    selector: 'JSXText[value=/\\$\\s*$/] + JSXExpressionContainer',
    message: MONEY_FORMAT_MESSAGE,
  },
  {
    selector: "Property[key.name='style'][value.value='currency']",
    message: MONEY_FORMAT_MESSAGE,
  },
];
const MONEY_FORMAT_EXCLUDED_FILES = [
  '**/*.test.ts',
  '**/*.test.tsx',
  '**/__tests__/**',
  'src/dashboard/frontend/src/test-utils/**',
];

module.exports = {
  root: true,
  env: {
    node: true,
    es2022: true,
  },
  parser: '@typescript-eslint/parser',
  parserOptions: {
    ecmaVersion: 2022,
    sourceType: 'module',
  },
  plugins: ['@typescript-eslint'],
  ignorePatterns: ['dist/', 'node_modules/', 'src/lib/caveman/*.js'],
  rules: {
    '@typescript-eslint/no-explicit-any': ['error', { ignoreRestArgs: true }],
  },
  overrides: [
    // PAN-6010: applies everywhere in non-test src/; the server and font
    // overrides below re-spread MONEY_FORMAT_SELECTORS into their own
    // no-restricted-syntax arrays, since ESLint replaces (not merges) a
    // rule's options across overrides matching the same file.
    {
      files: ['src/**/*.ts', 'src/**/*.tsx'],
      excludedFiles: MONEY_FORMAT_EXCLUDED_FILES,
      rules: {
        'no-restricted-syntax': ['error', ...MONEY_FORMAT_SELECTORS],
      },
    },
    {
      files: ['src/dashboard/server/**/*.ts'],
      excludedFiles: [
        'src/dashboard/server/**/*.test.ts',
        'src/dashboard/server/**/__tests__/**/*.ts',
      ],
      rules: {
        'no-restricted-syntax': [
          'error',
          ...MONEY_FORMAT_SELECTORS,
          {
            selector: "ImportSpecifier[imported.name='execSync']",
            message: 'Dashboard server code must not import execSync; use async execFile/spawn helpers instead.',
          },
          {
            selector: "ImportSpecifier[imported.name='execFileSync']",
            message: 'Dashboard server code must not import execFileSync; use async execFile/spawn helpers instead.',
          },
          {
            selector: "ImportSpecifier[imported.name='spawnSync']",
            message: 'Dashboard server code must not import spawnSync; use async execFile/spawn helpers instead.',
          },
          {
            selector: "ImportSpecifier[imported.name='listSessionsSync']",
            message: 'Dashboard server code must not import listSessionsSync; use listSessions() from lib/tmux instead.',
          },
          {
            selector: "CallExpression[callee.name='execSync']",
            message: 'Dashboard server code must not call execSync; use async execFile/spawn helpers instead.',
          },
          {
            selector: "CallExpression[callee.name='execFileSync']",
            message: 'Dashboard server code must not call execFileSync; use async execFile/spawn helpers instead.',
          },
          {
            selector: "CallExpression[callee.name='spawnSync']",
            message: 'Dashboard server code must not call spawnSync; use async execFile/spawn helpers instead.',
          },
        ],
      },
    },
    {
      files: ['src/dashboard/frontend/src/**/*.ts', 'src/dashboard/frontend/src/**/*.tsx'],
      excludedFiles: [
        'src/dashboard/frontend/src/**/*.test.ts',
        'src/dashboard/frontend/src/**/*.test.tsx',
        'src/dashboard/frontend/src/**/__tests__/**',
        'src/dashboard/frontend/src/test-utils/**',
      ],
      plugins: ['react-hooks'],
      rules: {
        ...REACT_COMPILER_RULES,
        // The compiler validates memo dependencies itself; PAN-4561 Decision 6 keeps this off.
        'react-hooks/exhaustive-deps': 'off',
      },
    },
    // PAN-5929: components here must use the theme font tokens (font-display,
    // font-body, font-mono, font-mono-ui), never a hardcoded family.
    {
      files: [
        'src/dashboard/frontend/src/components/resources/**/*.{ts,tsx}',
        'src/dashboard/frontend/src/components/Stage/cockpit/**/*.{ts,tsx}',
      ],
      excludedFiles: ['**/*.test.ts', '**/*.test.tsx', '**/__tests__/**'],
      rules: {
        'no-restricted-syntax': [
          'error',
          ...MONEY_FORMAT_SELECTORS,
          {
            selector: 'Literal[value=/font-\\[(?![0-9]|var\\()/]',
            message: 'Hardcoded font family. Use font-display, font-body, font-mono or font-mono-ui so the active theme applies (PAN-5929).',
          },
          {
            selector: 'TemplateElement[value.raw=/font-\\[(?![0-9]|var\\()/]',
            message: 'Hardcoded font family. Use font-display, font-body, font-mono or font-mono-ui so the active theme applies (PAN-5929).',
          },
          {
            selector: "Property[key.name='fontFamily'] > Literal[value!=/^var\\(--font-/]",
            message: 'Hardcoded fontFamily. Use a var(--font-*) token so the active theme applies (PAN-5929).',
          },
        ],
      },
    },
    // PAN-6626: route handlers in frontend Playwright specs never call route.fetch()
    // directly; a context closing mid-handler fails the test. Use fetchForRoute and
    // closeContextQuietly from tests/fixtures/route-teardown.ts.
    {
      files: ['src/dashboard/frontend/tests/**/*.spec.ts'],
      // route-teardown.spec.ts reproduces the race with raw route.fetch() on purpose.
      excludedFiles: ['src/dashboard/frontend/tests/route-teardown.spec.ts'],
      rules: {
        'no-restricted-syntax': [
          'error',
          ...MONEY_FORMAT_SELECTORS,
          {
            selector: "CallExpression[callee.type='MemberExpression'][callee.property.name='fetch']",
            message:
              'Call fetchForRoute(route, read) from tests/fixtures/route-teardown.ts instead of route.fetch(), and close the context with closeContextQuietly (PAN-6626).',
          },
        ],
      },
    },
    ...(compilerAllowlist.length
      ? [{ files: compilerAllowlist, rules: Object.fromEntries(Object.keys(REACT_COMPILER_RULES).map((r) => [r, 'off'])) }]
      : []),
    {
      files: ['**/*.test.ts', '**/*.test.tsx', '**/__tests__/**'],
      rules: {
        '@typescript-eslint/no-explicit-any': 'off',
      },
    },
    ...(anyAllowlist.length
      ? [
          {
            files: anyAllowlist,
            rules: {
              '@typescript-eslint/no-explicit-any': 'off',
            },
          },
        ]
      : []),
  ],
};
