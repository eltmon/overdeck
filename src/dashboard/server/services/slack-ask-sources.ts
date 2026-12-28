/** What Slack-started work waits for, and its doors (PAN-6602 WI-3): `chat-ask-sources.ts` with the path "Slack". */
import * as chat from './chat-ask-sources.js';

export type { AskAnswer, AskResult, ChannelAnswer, ChatAskSourceDeps as SlackAskSourceDeps, ChatAskSources as SlackAskSources, PendingAsk } from './chat-ask-sources.js';

/** The path that the record of a permission answer names. */
const VIA = 'Slack';

export function createSlackAskSources(deps?: chat.ChatAskSourceDeps): chat.ChatAskSources {
  return chat.createChatAskSources(VIA, deps);
}

export function answerAgentChannel(answer: chat.ChannelAnswer): ReturnType<typeof chat.answerAgentChannel> {
  return chat.answerAgentChannel(answer, VIA);
}
