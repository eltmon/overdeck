import { describe, expect, it } from 'vitest';

import { getFriendlyModelName } from '../dashboard-utils';

describe('getFriendlyModelName', () => {
  it('names Fable 5.2, Fable 5.1 and Fable 5 apart', () => {
    expect(getFriendlyModelName('claude-fable-5-2')).toBe('Fable 5.2');
    expect(getFriendlyModelName('claude-fable-5-1')).toBe('Fable 5.1');
    expect(getFriendlyModelName('claude-fable-5')).toBe('Fable 5');
    expect(getFriendlyModelName('claude-opus-5-5')).toBe('Opus 5.5');
  });

  it('keeps the gateway in the name of a gateway model (PAN-8204)', () => {
    expect(getFriendlyModelName('custom:acme/openai/gpt-5.5')).toBe('acme/openai/gpt-5.5');
  });

  it('matches Opus 5.5 before the broader Opus 5 pattern', () => {
    expect(getFriendlyModelName('claude-opus-5-5')).toBe('Opus 5.5');
    expect(getFriendlyModelName('claude-opus-5.5')).toBe('Opus 5.5');
    expect(getFriendlyModelName('claude-opus-5')).toBe('Opus 5');
  });

  it('names Haiku 5.5 and Haiku 4.5 apart', () => {
    expect(getFriendlyModelName('claude-haiku-5-5')).toBe('Haiku 5.5');
    expect(getFriendlyModelName('claude-haiku-4-5-20251001')).toBe('Haiku 4.5');
    expect(getFriendlyModelName('claude-haiku-4-5')).toBe('Haiku 4.5');
  });

  it('names Gemini 4 Argon before the Gemini 3 patterns', () => {
    expect(getFriendlyModelName('gemini-4-argon')).toBe('Gemini 4 Argon');
    expect(getFriendlyModelName('google/gemini-4-argon')).toBe('Gemini 4 Argon');
    expect(getFriendlyModelName('gemini-3.1-pro-preview')).toBe('Gemini 3.1 Pro');
  });

  it('matches Sonnet 5.5 before the broader Sonnet 5 pattern (PAN-4327)', () => {
    expect(getFriendlyModelName('claude-sonnet-5-5')).toBe('Sonnet 5.5');
    expect(getFriendlyModelName('claude-sonnet-5')).toBe('Sonnet 5');
  });

  it('names Opus 5.6 and Sonnet 5.6 before their 5.5 and 5 patterns (PAN-7017)', () => {
    expect(getFriendlyModelName('claude-opus-5-6')).toBe('Opus 5.6');
    expect(getFriendlyModelName('claude-opus-5.6')).toBe('Opus 5.6');
    expect(getFriendlyModelName('global.anthropic.claude-opus-5-6')).toBe('Opus 5.6');
    expect(getFriendlyModelName('claude-sonnet-5-6')).toBe('Sonnet 5.6');
    expect(getFriendlyModelName('claude-sonnet-5.6')).toBe('Sonnet 5.6');
    expect(getFriendlyModelName('global.anthropic.claude-sonnet-5-6')).toBe('Sonnet 5.6');
    expect(getFriendlyModelName('claude-opus-5-5')).toBe('Opus 5.5');
    expect(getFriendlyModelName('claude-sonnet-5-5')).toBe('Sonnet 5.5');
  });

  it('keeps GPT-6.1 Sol and GPT-6 Sol distinct (PAN-4422)', () => {
    expect(getFriendlyModelName('gpt-6.1-sol')).toBe('GPT-6.1 Sol');
    expect(getFriendlyModelName('gpt-6-sol')).toBe('GPT-6 Sol');
  });

  it('names GPT-6.2 Astra and GPT-6.2 Sol distinctly from GPT-6 and GPT-6.1 (PAN-5522)', () => {
    expect(getFriendlyModelName('gpt-6.2-astra')).toBe('GPT-6.2 Astra');
    expect(getFriendlyModelName('gpt-6.2-sol')).toBe('GPT-6.2 Sol');
    expect(getFriendlyModelName('gpt-6.1-sol')).toBe('GPT-6.1 Sol');
  });

  it('names GPT-6.3 Astra distinctly from GPT-6.2 Astra (PAN-6432)', () => {
    expect(getFriendlyModelName('gpt-6.3-astra')).toBe('GPT-6.3 Astra');
    expect(getFriendlyModelName('gpt-6.2-astra')).toBe('GPT-6.2 Astra');
  });

  it('keeps GPT-6.1 Terra and GPT-5.6 Terra distinct (PAN-4633)', () => {
    expect(getFriendlyModelName('gpt-6.1-terra')).toBe('GPT-6.1 Terra');
    expect(getFriendlyModelName('gpt-5.6-terra')).toBe('GPT-5.6 Terra');
    expect(getFriendlyModelName('gpt-6-rosalind')).toBe('GPT-6 Rosalind');
    expect(getFriendlyModelName('gpt-6-astra-law')).toBe('GPT-6 Astra for Law');
  });
});
