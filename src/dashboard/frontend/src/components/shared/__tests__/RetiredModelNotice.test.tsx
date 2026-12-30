/** PAN-8044: the sentence under a chosen model that is no longer offered, and the drafts that show it. */
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MODEL_DEPRECATIONS } from '../../../../../../lib/model-deprecations.js';
import { applyDefaultConversationModel, getDefaultConversationModel } from '../../chat/defaultConversationModel';
import { loadStoredModel } from '../../chat/ModelPicker';
import { RetiredDraftNotice } from '../../chat/RetiredDraftNotice';
import { RetiredModelNotice, RetiredModelOption, storedModelName } from '../RetiredModelNotice';

const PICK = 'conv-composer-model';

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-29T12:00:00Z') });
  localStorage.clear();
  applyDefaultConversationModel('claude-opus-5-6');
});
afterEach(() => { vi.useRealTimers(); });

describe('RetiredModelNotice', () => {
  it('names who ended the model, since when and what runs, and offers the successor', () => {
    const onUse = vi.fn();
    render(<RetiredModelNotice modelId="grok-build-0.1" onUse={onUse} />);
    expect(screen.getByRole('status')).toHaveTextContent(/is no longer offered by xAI since 2026-11-19\. It runs on Grok 4\.7/);
    fireEvent.click(screen.getByRole('button', { name: 'Use Grok 4.7' }));
    expect(onUse).toHaveBeenCalledWith('grok-4.7');
  });

  it('speaks of a date ahead as an end to come, and has no button without a handler', () => {
    render(<RetiredModelNotice modelId="codestral-latest" />);
    expect(screen.getByRole('status')).toHaveTextContent(/^Mistral ends .+ on 2026-12-31\. It runs on /);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it.each(['claude-opus-5-6', 'workhorse:mid', 'parent', '', null, undefined])('renders nothing for %s', (modelId) => {
    const { container } = render(<><RetiredModelNotice modelId={modelId} onUse={vi.fn()} /><RetiredModelOption value={modelId} /></>);
    expect(container).toBeEmptyDOMElement();
  });

  it('labels a stored model that no list offers, and leaves a live one', () => {
    expect(storedModelName('gemini-4-argon')).toBe('Gemini 4 Argon (no longer offered)');
    expect(storedModelName('some/live-model')).toBe('some/live-model');
  });
});

describe('a draft on a retired model', () => {
  it('starts on the successor of the last picked model and says so until Dismiss', () => {
    localStorage.setItem(PICK, 'gemini-4-argon');
    const model = loadStoredModel();
    expect(model).toBe('gemini-4-carbon');
    const { container, unmount } = render(<RetiredDraftNotice model={model} />);
    expect(screen.getByRole('status')).toHaveTextContent(/^Gemini 4 Argon is no longer offered by Google since 2026-12-15\. It runs on Gemini 4 Carbon/);
    expect(localStorage.getItem(PICK)).toBe('gemini-4-argon');

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(container).toBeEmptyDOMElement();
    expect(localStorage.getItem(PICK)).toBe('gemini-4-carbon');
    unmount();
    expect(render(<RetiredDraftNotice model={loadStoredModel()} />).container).toBeEmptyDOMElement();
  });

  it('starts on the successor of the default model of the settings, also one that Overdeck itself retired', () => {
    applyDefaultConversationModel('gpt-5.5');
    const successor = MODEL_DEPRECATIONS['gpt-5.5']!;
    expect(getDefaultConversationModel()).toBe(successor);
    expect(loadStoredModel()).toBe(successor);
    render(<RetiredDraftNotice model={successor} />);
    expect(screen.getByRole('status')).toHaveTextContent(/is no longer offered in Overdeck\. It runs on /);
  });

  it('says nothing about a live model, or once the user picked another one', () => {
    localStorage.setItem(PICK, 'gemini-4-argon');
    expect(render(<RetiredDraftNotice model="claude-opus-5-6" />).container).toBeEmptyDOMElement();
  });
});
