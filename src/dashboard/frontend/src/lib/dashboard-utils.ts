export function formatRelativeTime(isoString: string): string {
  const now = Date.now();
  const then = new Date(isoString).getTime();
  const diffMs = now - then;
  if (diffMs < 0) return 'just now';
  const seconds = Math.floor(diffMs / 1000);
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

export function isStale(isoString: string, thresholdMinutes = 30): boolean {
  return Date.now() - new Date(isoString).getTime() > thresholdMinutes * 60 * 1000;
}

/** Names for exact ids of the other providers; an optional `provider/` prefix is ignored (PAN-8044). */
const FRIENDLY_MODEL_NAMES: Readonly<Record<string, string>> = {
  'k3.2-flash': 'Kimi K3.2 Flash',
  'glm-5.4': 'GLM 5.4',
  'MiniMax-M4': 'MiniMax M4',
  'MiniMax-M4-Highspeed': 'MiniMax M4 Highspeed',
  'qwen4-max': 'Qwen4 Max',
  'mistral-5-flash': 'Mistral 5 Flash',
  'mistral-5-nano': 'Mistral 5 Nano',
  'muse-ember-1.1': 'Muse Ember 1.1',
  'grok-5-beta': 'Grok 5 (beta)',
  'grok-4.6': 'Grok 4.6',
  'grok-4.5': 'Grok 4.5',
  'qwen3.8-27b': 'Qwen3.8 27B',
  'qwen-3.8-27b': 'Qwen 3.8 27B',
  'inkling-2-small': 'Inkling 2 Small',
};

export function getFriendlyModelName(fullModel: string | undefined | null): string {
  if (!fullModel) return 'Unknown';
  // PAN-8204: which gateway serves a model is part of its name, also when the id holds a familiar model name.
  if (fullModel.startsWith('custom:')) return fullModel.slice('custom:'.length);

  // Normalize legacy provider-prefixed models without surfacing a routing badge.
  const backingModel = fullModel.replace(/^(?:oai|cx|go)@/, '');

  // Anthropic models
  if (backingModel.includes('fable-5-2') || backingModel.includes('fable-5.2') || backingModel.includes('fable.5.2')) return 'Fable 5.2';
  if (backingModel.includes('fable-5-1') || backingModel.includes('fable-5.1') || backingModel.includes('fable.5.1')) return 'Fable 5.1';
  if (backingModel.includes('fable')) return 'Fable 5';
  if (backingModel.includes('opus-5-6') || backingModel.includes('opus-5.6') || backingModel.includes('opus.5.6')) return 'Opus 5.6';
  if (backingModel.includes('opus-5-5') || backingModel.includes('opus-5.5') || backingModel.includes('opus.5.5')) return 'Opus 5.5';
  if (backingModel.includes('opus-5') || backingModel.includes('opus.5')) return 'Opus 5';
  if (backingModel.includes('opus-4-8') || backingModel.includes('opus-4.8')) return 'Opus 4.8';
  if (backingModel.includes('opus-4-7') || backingModel.includes('opus-4.7')) return 'Opus 4.7';
  if (backingModel.includes('opus-4-6') || backingModel.includes('opus-4.6')) return 'Opus 4.6';
  if (backingModel.includes('opus-4-5') || backingModel.includes('opus-4.5')) return 'Opus 4.5';
  if (backingModel.includes('opus-4-1')) return 'Opus 4.1';
  if (backingModel.includes('opus-4') || backingModel.includes('opus')) return 'Opus 4';
  if (backingModel.includes('sonnet-5-6') || backingModel.includes('sonnet-5.6') || backingModel.includes('sonnet.5.6')) return 'Sonnet 5.6';
  if (backingModel.includes('sonnet-5-5') || backingModel.includes('sonnet-5.5') || backingModel.includes('sonnet.5.5')) return 'Sonnet 5.5';
  if (backingModel.includes('sonnet-5') || backingModel.includes('sonnet.5')) return 'Sonnet 5';
  if (backingModel.includes('sonnet-4-6') || backingModel.includes('sonnet-4.6')) return 'Sonnet 4.6';
  if (backingModel.includes('sonnet-4-5') || backingModel.includes('sonnet-4.5')) return 'Sonnet 4.5';
  if (backingModel.includes('sonnet-4') || backingModel.includes('sonnet')) return 'Sonnet 4';
  if (backingModel.includes('haiku-5-5') || backingModel.includes('haiku-5.5') || backingModel.includes('haiku.5.5')) return 'Haiku 5.5';
  if (backingModel.includes('haiku-4-5') || backingModel.includes('haiku-4.5')) return 'Haiku 4.5';
  if (backingModel.includes('haiku-3')) return 'Haiku 3';
  if (backingModel.includes('haiku')) return 'Haiku 4.5';

  // OpenAI models ([372k] long-context variants before their base ids)
  if (backingModel.includes('gpt-6-astra-law')) return 'GPT-6 Astra for Law';
  if (backingModel.includes('gpt-6-astra')) return 'GPT-6 Astra';
  if (backingModel.includes('gpt-6-rosalind')) return 'GPT-6 Rosalind';
  if (backingModel.includes('gpt-6.3-astra')) return 'GPT-6.3 Astra';
  if (backingModel.includes('gpt-6.2-astra')) return 'GPT-6.2 Astra';
  if (backingModel.includes('gpt-6.2-sol')) return 'GPT-6.2 Sol';
  if (backingModel.includes('gpt-6.1-sol')) return 'GPT-6.1 Sol';
  if (backingModel.includes('gpt-6.1-terra')) return 'GPT-6.1 Terra';
  if (backingModel.includes('gpt-6-sol')) return 'GPT-6 Sol';
  if (backingModel.includes('gpt-6-luna')) return 'GPT-6 Luna';
  if (backingModel.includes('gpt-5.6-sol[372k]')) return 'GPT-5.6 Sol 372K';
  if (backingModel.includes('gpt-5.6-terra[372k]')) return 'GPT-5.6 Terra 372K';
  if (backingModel.includes('gpt-5.6-luna[372k]')) return 'GPT-5.6 Luna 372K';
  if (backingModel.includes('gpt-5.6-sol')) return 'GPT-5.6 Sol';
  if (backingModel.includes('gpt-5.6-terra')) return 'GPT-5.6 Terra';
  if (backingModel.includes('gpt-5.6-luna')) return 'GPT-5.6 Luna';
  if (backingModel.includes('gpt-5.5-pro')) return 'GPT-5.5 Pro';
  if (backingModel.includes('gpt-5.5')) return 'GPT-5.5';
  if (backingModel.includes('gpt-5.4-pro')) return 'GPT-5.4 Pro';
  if (backingModel.includes('gpt-5.4-mini')) return 'GPT-5.4 Mini';
  if (backingModel.includes('gpt-5.4')) return 'GPT-5.4';
  if (backingModel.includes('gpt-5.3-codex')) return 'GPT-5.3 Codex';
  if (backingModel.includes('gpt-5.3')) return 'GPT-5.3';
  if (backingModel.includes('gpt-5.2')) return 'GPT-5.2';
  if (backingModel.includes('gpt-5.1')) return 'GPT-5.1';
  if (backingModel.includes('gpt-5')) return 'GPT-5';
  if (backingModel.includes('gpt-4o')) return 'GPT-4o';
  if (backingModel.includes('gpt-4')) return 'GPT-4';
  if (backingModel.includes('gpt-3')) return 'GPT-3';
  if (backingModel.includes('o4-mini') || backingModel === 'o4-mini') return 'O4 Mini';
  if (backingModel.includes('o3-mini')) return 'O3 Mini';
  if (backingModel.includes('o3')) return 'O3';
  if (backingModel.includes('o1')) return 'O1';

  // Google models
  if (backingModel.includes('gemini-4-argon')) return 'Gemini 4 Argon';
  if (backingModel.includes('gemini-4-neon')) return 'Gemini 4 Neon';
  if (backingModel.includes('gemini-4-carbon')) return 'Gemini 4 Carbon';
  if (backingModel.includes('gemini-4-hydrogen')) return 'Gemini 4 Hydrogen';
  if (backingModel.includes('gemini-4')) return 'Gemini 4';
  if (backingModel.includes('gemini-helium')) return 'Gemini Helium';
  if (backingModel.includes('gemini-3.1-pro-preview') || backingModel.includes('gemini-3.1-pro')) return 'Gemini 3.1 Pro';
  if (backingModel.includes('gemini-3.5-flash-lite')) return 'Gemini 3.5 Flash Lite';
  if (backingModel.includes('gemini-3.5-flash')) return 'Gemini 3.5 Flash';
  if (backingModel.includes('gemini-3.5-pro')) return 'Gemini 3.5 Pro';
  if (backingModel.includes('gemini-3.5')) return 'Gemini 3.5';
  if (backingModel.includes('gemini-3-flash')) return 'Gemini 3 Flash';
  if (backingModel.includes('gemini-3')) return 'Gemini 3';
  if (backingModel.includes('gemini-2.5')) return 'Gemini 2.5';
  if (backingModel.includes('gemini')) return 'Gemini';

  return FRIENDLY_MODEL_NAMES[backingModel.slice(backingModel.lastIndexOf('/') + 1)] ?? fullModel;
}
