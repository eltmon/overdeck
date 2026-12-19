/**
 * Message-topic edges for the architecture-map generator (PAN-6712 WI-6,
 * D-11, FR-7).
 *
 * Only string literals count: `'…'`, `"…"` or a backtick literal without
 * `${`, none spanning a newline. A destination held in a variable, a constant
 * or an interpolated template is not read.
 *
 * | Rule | Language | Pattern | Topic |
 * | --- | --- | --- | --- |
 * | P1 | JVM | `convertAndSend(Q, …)` | T |
 * | P2 | JVM | `convertAndSendToUser(user, Q, …)` | `/user` + T (T starts with `/`) |
 * | P3 | JVM | `@SendTo(Q)` / `@SendTo(value = Q)` | T |
 * | P4 | JVM | `@SendToUser(Q)` / `@SendToUser(value = Q)` | `/user` + T |
 * | P5 | JVM | `<…kafka…>.send(Q, …)` | T |
 * | P6 | JS/TS | `.send({ topic: Q, … })` | T |
 * | C1 | JVM | `@KafkaListener(… topics = Q or {Q, …} / [Q, …] …)` | each T |
 * | C2 | JVM | `@JmsListener(… destination = Q …)` | T |
 * | C3 | JS/TS | `subscribe(Q, …)` or `subscribe({ … topic/topics/destination: [Q …` | T |
 *
 * A producer box and a different consumer box of the same topic get one
 * edge producer → consumer; several topics between one pair merge into one
 * label.
 */
import type { GeneratedEdge } from './types.js';

export type TopicRole = 'producer' | 'consumer';

export interface TopicUse {
  topic: string;
  role: TopicRole;
}

const MAX_EDGE_LABEL = 120;
const USER_PREFIX = '/user';

/** One string literal; the whole literal (quotes included) is the last group. */
const Q = String.raw`('[^'\n]*'|"[^"\n]*"|\x60[^\x60\n]*\x60)`;

/** A literal's text, or null for an interpolated template literal. */
function literalText(literal: string): string | null {
  const text = literal.slice(1, -1);
  if (literal.startsWith('`') && text.includes('${')) return null;
  return text;
}

interface Found extends TopicUse {
  index: number;
}

interface SimpleRule {
  pattern: RegExp;
  role: TopicRole;
  topic: (text: string, match: RegExpMatchArray) => string | null;
}

const identity = (text: string): string => text;

const JVM_RULES: readonly SimpleRule[] = [
  // P1: the first argument only, so `convertAndSend("/a" + x, m)` is not read.
  { pattern: new RegExp(String.raw`\bconvertAndSend\s*\(\s*${Q}\s*[,)]`, 'g'), role: 'producer', topic: identity },
  // P2
  {
    pattern: new RegExp(String.raw`\bconvertAndSendToUser\s*\(\s*[^,()]+,\s*${Q}\s*[,)]`, 'g'),
    role: 'producer',
    topic: (text) => (text.startsWith('/') ? `${USER_PREFIX}${text}` : null),
  },
  // P3
  { pattern: new RegExp(String.raw`@SendTo\s*\(\s*(?:value\s*=\s*)?${Q}`, 'g'), role: 'producer', topic: identity },
  // P4
  {
    pattern: new RegExp(String.raw`@SendToUser\s*\(\s*(?:value\s*=\s*)?${Q}`, 'g'),
    role: 'producer',
    topic: (text) => `${USER_PREFIX}${text}`,
  },
  // P5: the receiver's name must contain "kafka", so `emailClient.send("x")` is not read.
  {
    pattern: new RegExp(String.raw`([A-Za-z_$][\w$]*)\.send\s*\(\s*${Q}\s*[,)]`, 'g'),
    role: 'producer',
    topic: (text, match) => (/kafka/i.test(match[1]) ? text : null),
  },
];

const JS_RULES: readonly SimpleRule[] = [
  // P6 (KafkaJS)
  { pattern: new RegExp(String.raw`\.send\s*\(\s*\{\s*topic\s*:\s*${Q}`, 'g'), role: 'producer', topic: identity },
  // C3, positional form
  { pattern: new RegExp(String.raw`\bsubscribe\s*\(\s*${Q}\s*[,)]`, 'g'), role: 'consumer', topic: identity },
  // C3, options-object form
  {
    pattern: new RegExp(String.raw`\bsubscribe\s*\(\s*\{[^}]{0,200}?\b(?:topic|topics|destination)\s*:\s*\[?\s*${Q}`, 'g'),
    role: 'consumer',
    topic: identity,
  },
];

function applyRules(text: string, rules: readonly SimpleRule[], out: Found[]): void {
  for (const rule of rules) {
    for (const match of text.matchAll(rule.pattern)) {
      const literal = literalText(match[match.length - 1]);
      if (literal === null) continue;
      const topic = rule.topic(literal, match);
      if (topic !== null && topic !== '') out.push({ topic, role: rule.role, index: match.index ?? 0 });
    }
  }
}

/** The text inside the parentheses that open at `open` (a `(`), skipping quoted strings. */
function parenthesized(text: string, open: number): string | null {
  let depth = 0;
  let quote: string | null = null;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (quote !== null) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    else if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return text.slice(open + 1, i);
    }
  }
  return null;
}

/** C1 and C2: an annotation attribute holding one literal or a `{…}`/`[…]` list of them. */
function applyAnnotationRule(text: string, annotation: string, attribute: string, allowList: boolean, out: Found[]): void {
  const opener = new RegExp(String.raw`@${annotation}\s*\(`, 'g');
  const single = new RegExp(String.raw`\b${attribute}\s*=\s*${Q}`);
  const list = new RegExp(String.raw`\b${attribute}\s*=\s*[{[]([^}\]]*)[}\]]`);
  for (const match of text.matchAll(opener)) {
    const index = match.index ?? 0;
    const body = parenthesized(text, index + match[0].length - 1);
    if (body === null) continue;
    const one = single.exec(body);
    if (one !== null) {
      const literal = literalText(one[1]);
      if (literal !== null && literal !== '') out.push({ topic: literal, role: 'consumer', index });
      continue;
    }
    if (!allowList) continue;
    const many = list.exec(body);
    if (many === null) continue;
    for (const entry of many[1].matchAll(new RegExp(Q, 'g'))) {
      const literal = literalText(entry[1]);
      if (literal !== null && literal !== '') out.push({ topic: literal, role: 'consumer', index });
    }
  }
}

/** Topic uses in a source file, in text order, duplicates kept. */
export function findTopicUses(text: string, lang: 'js' | 'jvm'): TopicUse[] {
  const found: Found[] = [];
  if (lang === 'jvm') {
    applyRules(text, JVM_RULES, found);
    applyAnnotationRule(text, 'KafkaListener', 'topics', true, found);
    applyAnnotationRule(text, 'JmsListener', 'destination', false, found);
  } else {
    applyRules(text, JS_RULES, found);
  }
  // A stable sort keeps rule order for uses that share an index.
  return found.sort((a, b) => a.index - b.index).map(({ topic, role }) => ({ topic, role }));
}

function edgeLabel(topics: readonly string[]): string {
  if (topics.length === 1) return `topic ${topics[0]}`.slice(0, MAX_EDGE_LABEL);
  const label = `topics ${topics.join(', ')}`;
  return label.length > MAX_EDGE_LABEL ? `${topics.length} topics` : label;
}

/**
 * One edge producer box → consumer box per pair that shares a topic, the
 * pair's topics merged into one label. Sorted by from, to, label.
 */
export function topicEdges(uses: ReadonlyArray<TopicUse & { boxId: string }>): GeneratedEdge[] {
  const producers = new Map<string, Set<string>>();
  const consumers = new Map<string, Set<string>>();
  for (const use of uses) {
    const byTopic = use.role === 'producer' ? producers : consumers;
    const boxes = byTopic.get(use.topic) ?? new Set<string>();
    boxes.add(use.boxId);
    byTopic.set(use.topic, boxes);
  }

  const pairTopics = new Map<string, { from: string; to: string; topics: Set<string> }>();
  for (const [topic, fromBoxes] of producers) {
    const toBoxes = consumers.get(topic);
    if (toBoxes === undefined) continue;
    for (const from of fromBoxes) {
      for (const to of toBoxes) {
        if (from === to) continue;
        const key = `${from}\0${to}`;
        const pair = pairTopics.get(key) ?? { from, to, topics: new Set<string>() };
        pair.topics.add(topic);
        pairTopics.set(key, pair);
      }
    }
  }

  return [...pairTopics.values()]
    .map(({ from, to, topics }) => ({ from, to, label: edgeLabel([...topics].sort()) }))
    .sort((a, b) => compare(a.from, b.from) || compare(a.to, b.to) || compare(a.label, b.label));
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
