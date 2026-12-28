import {
  Code,
  Beaker,
  Terminal,
  Brain,
  SplitSquareVertical,
  BarChart3,
  Route,
  MessageCircle,
  Key,
  GitBranch,
  Flag,
  Palette,
  Wrench,
  Monitor,
  ShieldCheck,
  ShieldAlert,
  Volume2,
  Mic,
  Gauge,
  Globe,
  Trash2,
  KeyRound,
  Mail,
  Smartphone,
  Archive,
  GitMerge,
  MousePointerClick,
  Coins,
  Wifi,
  type LucideIcon,
} from 'lucide-react';
import { SETTINGS_PLACES } from '@overdeck/contracts';
import { type BackgroundAiFeature } from './types';
import { type NavItem } from './primitives';

// Tracker definitions
/** One Settings row per `tracker_keys` entry; Jira has three (token, email, site) (PAN-5152). */
export type TrackerKeyId = 'linear' | 'github' | 'gitlab' | 'rally' | 'jira' | 'jira_email' | 'jira_base_url';
export type TrackerType = TrackerKeyId;
/** `secret: false` rows (the Jira email and site URL) render as plain text inputs. */
export const TRACKERS: { id: TrackerKeyId; name: string; icon: any; envVar: string; placeholder: string; secret?: boolean }[] = [
  { id: 'linear', name: 'Linear', icon: BarChart3, envVar: 'LINEAR_API_KEY', placeholder: 'lin_api_...' },
  { id: 'github', name: 'GitHub', icon: Code, envVar: 'GITHUB_TOKEN', placeholder: 'ghp_...' },
  { id: 'gitlab', name: 'GitLab', icon: GitBranch, envVar: 'GITLAB_TOKEN', placeholder: 'glpat-...' },
  { id: 'rally', name: 'Rally', icon: Flag, envVar: 'RALLY_API_KEY', placeholder: '_abc123...' },
  { id: 'jira', name: 'Jira API token', icon: KeyRound, envVar: 'JIRA_API_TOKEN', placeholder: 'ATATT3x...' },
  { id: 'jira_email', name: 'Jira account email', icon: Mail, envVar: 'JIRA_EMAIL', placeholder: 'you@company.com', secret: false },
  { id: 'jira_base_url', name: 'Jira site URL', icon: Globe, envVar: 'JIRA_BASE_URL', placeholder: 'https://acme.atlassian.net', secret: false },
];

/** Cost-ledger source tag per background feature (matches the backend tags). */
export const BG_FEATURE_COST_SOURCE: Record<BackgroundAiFeature, string> = {
  conversationTitles: 'background:conversationTitles',
  titleRefinement: 'background:titleRefinement',
  memoryExtraction: 'memory-extraction',
  memoryQueryExpansion: 'background:memoryQueryExpansion',
  conversationEnrichment: 'background:conversationEnrichment',
  sessionEmbeddings: 'background:sessionEmbeddings',
  summaryFork: 'background:summaryFork',
  ttsSummarizer: 'background:ttsSummarizer',
  jevTurnEndAssessment: 'background:jevTurnEndAssessment',
  jevAcceptanceCriteriaReview: 'background:jevAcceptanceCriteriaReview',
  jevMemoryRelevance: 'background:jevMemoryRelevance',
};

type NavPlace = Exclude<(typeof SETTINGS_PLACES)[number], { readonly parent: string } | { readonly nav: false }>;

/** The icon of each nav entry; the names and their order come from SETTINGS_PLACES (PAN-7826). */
const NAV_ICONS: Record<NavPlace['id'], LucideIcon> = {
  'model-routing': Route,
  providers: Key,
  permissions: ShieldCheck,
  security: ShieldAlert,
  'computer-use': MousePointerClick,
  'coding-agents': Terminal,
  'tiered-execution': Route,
  swarming: GitBranch,
  cloister: Flag,
  'close-out': Trash2,
  'merge-train-batching': GitMerge,
  'session-vault': Archive,
  anywhere: Smartphone,
  remote: Globe,
  'access-tokens': KeyRound,
  voice: Mic,
  conversations: MessageCircle,
  memory: Brain,
  'background-ai': Gauge,
  terminal: Terminal,
  browser: Globe,
  tts: Volume2,
  'tracker-keys': GitBranch,
  'github-identities': GitBranch,
  network: Wifi,
  usage: Gauge,
  currency: Coins,
  appearance: Palette,
  diff: SplitSquareVertical,
  desktop: Monitor,
  maintenance: Wrench,
  telemetry: BarChart3,
  experimental: Beaker,
};

export const SETTINGS_NAV_ITEMS: NavItem[] = SETTINGS_PLACES
  .filter((place): place is NavPlace => !('parent' in place) && !('nav' in place))
  .map(({ id, label }) => ({ id, label, icon: NAV_ICONS[id] }));
