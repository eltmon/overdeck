/**
 * Known packs for frontend work (PAN-7837): skills by the makers of the tools, fetched from the makers'
 * own repositories at fixed commits, or read from a project's installed npm packages. No text of a maker is kept in this repository.
 *
 * The source review of every pinned file is `docs/research/frontend-skill-packs.md`. Review the new
 * files there before you move a pin.
 */
import type { KnownPack } from './known-pack-types.js';

const VITE_PACK: KnownPack = {
  id: 'vite',
  displayName: 'Vite',
  author: 'Anthony Fu',
  aliases: ['vitejs', 'vitest'],
  summary:
    'Vite skill, written for Vite 8.3.5. The vitest skill is opt-in: it describes Vitest 5.1.0-beta.1 and is wrong for Vitest 4.',
  url: 'https://github.com/antfu/skills',
  // antfu/skills main head 2026-12-15
  ref: '33347c73b1227a4e15ee653fc4d617ac2e820b86',
  adapter: 'plain',
  // The repository also holds Anthony Fu's personal workflow skills; they are never extracted.
  archivePaths: ['skills/vite', 'skills/vitest'],
  optIn: ['vitest'],
  disclosure: 'Text only: the pack has no server and no scripts, and sends nothing. Free.',
};

const MOTION_PACK: KnownPack = {
  id: 'motion',
  displayName: 'Motion',
  author: 'Motion',
  aliases: ['framer', 'framer motion', 'framer-motion', 'motion.dev'],
  summary: 'Animation skills by the makers of Motion (formerly Framer Motion), with their documentation server.',
  url: 'https://github.com/motiondivision/ai-kit',
  // motiondivision/ai-kit main head 2026-11-28
  ref: '293de53a125d2f1626a5a315fe33d99b0b5349a6',
  adapter: 'plain',
  archivePaths: ['skills'],
  // These call tools only the paid Motion+ server has.
  optIn: ['css-spring', 'performance-audit', 'transition-preview'],
  mcpServers: { motion: { url: 'https://mcp.motion.dev' } },
  licenseNote: 'MIT, stated in packages/motion-ai/package.json (no LICENSE file)',
  disclosure:
    "Free: Motion's skills and its documentation server at mcp.motion.dev, which receives the search words your agent sends. " +
    'The skills also read further texts from that server while they run; those are not pinned. ' +
    'Motion+ (paid): the source of premium examples, CSS springs, MotionScore audits and the transition editor. ' +
    'The skills recommend moving from framer-motion to motion, and name npx motion-ai and npx motionscore, which load code from npm.',
};

const STITCH_PACK: KnownPack = {
  id: 'stitch',
  displayName: 'Stitch',
  author: 'Google Labs',
  aliases: ['google stitch', 'stitch-setup', 'stitch-design-md', 'stitch-react-components', 'design.md'],
  summary: "Google's Stitch skills with its design server: generate and edit designs, write DESIGN.md, turn designs into code.",
  url: 'https://github.com/google-labs-code/stitch-skills',
  // google-labs-code/stitch-skills main head 2026-12-21
  ref: '5f0a59a4b58fd4e1eac60b95447bfb8005412902',
  adapter: 'plain',
  skillsRoot: 'plugins',
  archivePaths: ['plugins'],
  // upload-to-stitch puts the key on a command line, stitch-loop runs on its own, and the other two
  // double skills from other sources and run installers.
  optIn: ['remotion', 'shadcn-ui', 'stitch-loop', 'upload-to-stitch'],
  mcpServers: {
    stitch: {
      // Not /mcp: only v2 has file_save, which uploads text without the agent handling the key.
      url: 'https://stitch.googleapis.com/mcp/v2',
      apiKey: {
        slot: 'stitch',
        header: 'X-Goog-Api-Key',
        label: 'Stitch API key (under API Keys in your Stitch settings)',
        getKeyUrl: 'https://stitch.withgoogle.com',
      },
    },
  },
  disclosure:
    "Agents call Google's Stitch server at stitch.googleapis.com with your Stitch API key. It reads, changes and deletes " +
    'your Stitch projects, and receives the prompts, pages and design files your agent sends. Some skills run the ' +
    "pack's scripts and install npm packages. upload-to-stitch is off: it looks for the key in agent config files and " +
    'puts it on a command line. code-to-design and manage-design-system name the same step for files the server does not take.',
};

const TANSTACK_PACK: KnownPack = {
  id: 'tanstack',
  displayName: 'TanStack',
  author: 'TanStack',
  aliases: [
    'react query', 'react-query', 'tanstack query', 'tanstack router', 'tanstack start', 'tanstack table', 'react table',
    'tanstack form', 'react form', 'tanstack virtual', 'react virtual', 'tanstack db', 'tanstack ai',
  ],
  summary:
    'Skills from the TanStack packages your project has installed: Router, Start, Table, DB and AI. TanStack Query, Form and Virtual ship none.',
  url: 'npm:@tanstack/*',
  ref: 'installed',
  adapter: 'npm-packages',
  disclosure:
    "The text comes from your project's node_modules. Some skills tell the agent to run npx or intent load, which loads " +
    'code from npm, or name skills of packages your project does not list.',
};

/** The known-pack entries `KNOWN_PACKS` spreads in, by id. */
export const FRONTEND_PACKS: Readonly<Record<string, KnownPack>> = {
  vite: VITE_PACK,
  motion: MOTION_PACK,
  stitch: STITCH_PACK,
  tanstack: TANSTACK_PACK,
};

/** A tool people search for that has no pack yet: its everyday names and the sentence a search shows. */
export interface KnownPackNote {
  names: readonly string[];
  text: string;
}

export const KNOWN_PACK_NOTES: readonly KnownPackNote[] = [
  {
    names: ['tailwind', 'tailwindcss', 'tailwind css'],
    text: 'No Tailwind pack yet. Overdeck compared the candidates; the choice is open.',
  },
  {
    names: ['radix', 'radix ui', 'radix-ui'],
    text: 'No Radix pack yet. Overdeck compared the candidates; the choice is open.',
  },
];
