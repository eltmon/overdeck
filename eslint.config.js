import { createRequire } from 'node:module';
import tsPlugin from '@typescript-eslint/eslint-plugin';
import tsParser from '@typescript-eslint/parser';
import reactHooks from 'eslint-plugin-react-hooks';

// The allowlists are read with require, so that lint still runs when one of them
// is deleted to write it anew (docs/DASHBOARD-ARCHITECTURE.md).
const require = createRequire(import.meta.url);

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
// PAN-6698: every GitHub call goes through a metered door, so the quota ledger
// sees it and the pause gate can stop it. The doors themselves are exempted by
// the last entry that sets no-restricted-syntax.
const RAW_GH_MESSAGE =
  'Call gh through runGh(args, { caller }) from src/lib/github-quota/run-gh.ts, so the call is metered and gated (PAN-6698).';
const RAW_GITHUB_FETCH_MESSAGE =
  'Call the GitHub REST API through a metered door: githubApi() in src/lib/github-app.ts (App) or the GitHubClient service (PAT) (PAN-6698).';
const RAW_GLAB_MESSAGE =
  'Run glab inside gitLabCall({ op }, () => …) from src/lib/gitlab-quota/gate.ts, so the call takes a network slot and is metered (PAN-7396).';
// The same call inside gitLabCall(…) is the door itself.
const outsideGitLabCall = (call) => `${call}:not(CallExpression[callee.name='gitLabCall'] CallExpression)`;
const RAW_GITHUB_SELECTORS = [
  {
    // Any execFile*/spawn* helper (execFileAsync, execFilePromise, spawnSync, …) run on the gh binary.
    selector: "CallExpression[callee.name=/^(execFile|spawn)\\w*$/][arguments.0.value='gh']",
    message: RAW_GH_MESSAGE,
  },
  {
    // Any exec* helper (exec, execAsync, execSync, …) given a `gh …` command line.
    selector: 'CallExpression[callee.name=/^exec\\w*$/][arguments.0.value=/^gh /]',
    message: RAW_GH_MESSAGE,
  },
  {
    selector: 'CallExpression[callee.name=/^exec\\w*$/][arguments.0.quasis.0.value.raw=/^gh /]',
    message: RAW_GH_MESSAGE,
  },
  {
    // The address itself, so a constant or an injected fetch cannot hide the request (PAN-7396).
    selector: 'Literal[value=/^https:\\/\\/api\\.github\\.com/]',
    message: RAW_GITHUB_FETCH_MESSAGE,
  },
  {
    selector: 'TemplateElement[value.raw=/^https:\\/\\/api\\.github\\.com/]',
    message: RAW_GITHUB_FETCH_MESSAGE,
  },
  {
    selector: outsideGitLabCall("CallExpression[callee.name=/^(execFile|spawn)\\w*$/][arguments.0.value='glab']"),
    message: RAW_GLAB_MESSAGE,
  },
  {
    selector: outsideGitLabCall('CallExpression[callee.name=/^exec\\w*$/][arguments.0.value=/^glab /]'),
    message: RAW_GLAB_MESSAGE,
  },
  {
    selector: outsideGitLabCall('CallExpression[callee.name=/^exec\\w*$/][arguments.0.quasis.0.value.raw=/^glab /]'),
    message: RAW_GLAB_MESSAGE,
  },
  {
    selector: "NewExpression[callee.name='Octokit']",
    message:
      'Construct Octokit with createMeteredOctokit(options, caller) from src/lib/github-quota/octokit-meter.ts, so its requests are metered (PAN-6698).',
  },
];
// PAN-7803: two ways into effect 4.0.0-beta.73 that have a published flaw. Nothing here uses them; when effect is
// raised to 4.0.0-beta.103 or later (#4551), these selectors and the toml lines of clean-install-exceptions.json go.
const EFFECT_COOKIE_MESSAGE =
  'Do not write cookies with effect: its check lets a name, domain or path add attributes (GHSA-chp3-j5qr-2vfr, PAN-7803). Send a Set-Cookie header, as routes/pairing.ts does.';
const EFFECT_FLAW_SELECTORS = [
  {
    selector: "MemberExpression[object.name='HttpServerResponse'][property.name=/^(set|expire|update|merge|replace)Cookie/]",
    message: EFFECT_COOKIE_MESSAGE,
  },
  { selector: "MemberExpression[object.name='Cookies'][property.name=/^(make|set)/]", message: EFFECT_COOKIE_MESSAGE },
  {
    selector: 'ImportDeclaration[source.value=/^effect\\/unstable\\/http/] > ImportSpecifier[imported.name=/^(securitySetCookie|makeCookie|(set|expire|update|merge|replace)(All)?Cookie)/]',
    message: EFFECT_COOKIE_MESSAGE,
  },
  {
    // Headers and UrlParams have a `set` and a `setAll` too.
    selector: 'ImportDeclaration[source.value=/^effect\\/unstable\\/http\\/Cookies$/] > ImportSpecifier[imported.name=/^set(All)?(Unsafe)?$/]',
    message: EFFECT_COOKIE_MESSAGE,
  },
  { selector: "MemberExpression[object.name='HttpApiBuilder'][property.name='securitySetCookie']", message: EFFECT_COOKIE_MESSAGE },
  {
    selector: 'ImportDeclaration[source.value=/^effect\\/unstable\\/cli/]',
    message: 'Do not use effect/unstable/cli: it reads TOML with a flawed parser (GHSA-h895-cgqg-jf52, PAN-7803). The CLI uses commander.',
  },
];
// The doors: the only files that may exec gh or fetch api.github.com directly.
const GITHUB_DOOR_FILES = [
  'src/lib/github-quota/run-gh.ts',
  'src/lib/github-quota/rest-meter.ts',
  'src/lib/github-quota/github-rest.ts',
  'src/lib/github-quota/user-token.ts',
  'src/lib/github-quota/octokit-meter.ts',
  'src/lib/github-quota/gh-api-fetch.ts',
  'src/lib/github-quota/graphql-partial.ts',
  'src/lib/github-quota/graphql-write.ts',
  'src/lib/github-app.ts',
  // Both send their one release lookup through gitHubNetworkCall.
  'src/lib/update-manager.ts',
  'src/lib/installers/mnemos.ts',
  'src/dashboard/server/services/github-client.ts',
];
const MONEY_FORMAT_EXCLUDED_FILES = [
  '**/*.test.ts',
  '**/*.test.tsx',
  '**/__tests__/**',
  'src/dashboard/frontend/src/test-utils/**',
];

export default [
  { ignores: ['**/dist/', 'src/lib/caveman/*.js', '**/*.mjs', '**/*.cjs'] },
  // Without `files`, ESLint would skip every file that no entry below names.
  {
    files: ['**/*.{js,ts,tsx}'],
    languageOptions: {
      parser: tsParser,
      ecmaVersion: 2022,
      sourceType: 'module',
    },
    linterOptions: { reportUnusedDisableDirectives: 'off' },
    plugins: { '@typescript-eslint': tsPlugin },
    rules: {
      '@typescript-eslint/no-explicit-any': ['error', { ignoreRestArgs: true }],
    },
  },
  // PAN-6010: applies everywhere in non-test src/; the server and font
  // entries below re-spread MONEY_FORMAT_SELECTORS and RAW_GITHUB_SELECTORS
  // into their own no-restricted-syntax arrays, since ESLint replaces (not
  // merges) a rule's options across entries matching the same file.
  {
    files: ['src/**/*.ts', 'src/**/*.tsx'],
    ignores: MONEY_FORMAT_EXCLUDED_FILES,
    rules: {
      'no-restricted-syntax': ['error', ...MONEY_FORMAT_SELECTORS, ...EFFECT_FLAW_SELECTORS, ...RAW_GITHUB_SELECTORS],
    },
  },
  {
    files: ['src/dashboard/server/**/*.ts'],
    ignores: [
      'src/dashboard/server/**/*.test.ts',
      'src/dashboard/server/**/__tests__/**/*.ts',
    ],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...MONEY_FORMAT_SELECTORS,
        ...EFFECT_FLAW_SELECTORS,
        ...RAW_GITHUB_SELECTORS,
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
    ignores: [
      'src/dashboard/frontend/src/**/*.test.ts',
      'src/dashboard/frontend/src/**/*.test.tsx',
      'src/dashboard/frontend/src/**/__tests__/**',
      'src/dashboard/frontend/src/test-utils/**',
    ],
    plugins: { 'react-hooks': reactHooks },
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
    ignores: ['**/*.test.ts', '**/*.test.tsx', '**/__tests__/**'],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...MONEY_FORMAT_SELECTORS,
        ...RAW_GITHUB_SELECTORS,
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
    ignores: ['src/dashboard/frontend/tests/route-teardown.spec.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...MONEY_FORMAT_SELECTORS,
        ...RAW_GITHUB_SELECTORS,
        {
          selector: "CallExpression[callee.type='MemberExpression'][callee.property.name='fetch']",
          message:
            'Call fetchForRoute(route, read) from tests/fixtures/route-teardown.ts instead of route.fetch(), and close the context with closeContextQuietly (PAN-6626).',
        },
      ],
    },
  },
  // PAN-6698: the doors keep every other restriction except the raw-GitHub one.
  // Last of the no-restricted-syntax entries, so it wins for these files.
  {
    files: GITHUB_DOOR_FILES,
    rules: {
      'no-restricted-syntax': ['error', ...MONEY_FORMAT_SELECTORS, ...EFFECT_FLAW_SELECTORS],
    },
  },
  // PAN-6907: process.exit() drops output still queued for a pipe.
  {
    files: ['src/cli/commands/**/*.ts'],
    ignores: ['**/*.test.ts', '**/__tests__/**'],
    rules: {
      'no-restricted-properties': ['error', {
        object: 'process',
        property: 'exit',
        message: 'Use exitCli(code) from src/cli/exit.ts: process.exit() drops output still queued for a pipe (PAN-6907).',
      }],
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
];
