import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import {
  GitHubIcon,
  HARNESS_BRANDS,
  HarnessLogo,
  PROVIDER_BRANDS,
  ProviderLogo,
} from '../index';

describe('shared branding registry', () => {
  it('defines every provider and harness brand with labels, colors, and icons', () => {
    expect(Object.keys(PROVIDER_BRANDS)).toEqual([
      'opencode',
      'opencode-go',
      'grok',
      'meta',
      'anthropic',
      'openai',
      'google',
      'minimax',
      'zai',
      'kimi',
      'mimo',
      'nous',
      'dashscope',
      'xai',
      'openrouter',
      'custom',
    ]);
    expect(Object.keys(HARNESS_BRANDS)).toEqual(['opencode', 'muse', 'claude-code', 'codex', 'pi', 'ohmypi', 'acp', 'kimi-code', 'prime-agent', 'grok', 'antigravity']);

    for (const brand of [...Object.values(PROVIDER_BRANDS), ...Object.values(HARNESS_BRANDS)]) {
      expect(brand.id).toBeTruthy();
      expect(brand.label).toBeTruthy();
      expect(brand.color).toMatch(/^#/);
      const { container, unmount } = render(<brand.Icon />);
      expect(container.querySelector('svg')).toBeInTheDocument();
      unmount();
    }
  });

  it('renders harness logos with the expected provider marks and pi glyph tile', () => {
    const { rerender } = render(<HarnessLogo harness="claude-code" />);

    expect(screen.getByLabelText('Claude Code logo')).toHaveAttribute('viewBox', '0 0 256 257');

    rerender(<HarnessLogo harness="codex" />);
    expect(screen.getByLabelText('Codex logo')).toHaveAttribute('viewBox', '0 0 256 260');

    rerender(<HarnessLogo harness="ohmypi" />);
    expect(screen.getByLabelText('oh-my-pi logo')).toBeInTheDocument();
    expect(screen.getByText('π')).toBeInTheDocument();

    rerender(<HarnessLogo harness="acp" />);
    expect(screen.getByLabelText('ACP logo')).toBeInTheDocument();
    expect(screen.getByText('ACP')).toBeInTheDocument();

    rerender(<HarnessLogo harness="kimi-code" />);
    expect(screen.getByLabelText('Kimi Code logo')).toBeInTheDocument();
  });

  it('renders every known provider as an inline SVG mark and falls back to a letter badge for unknown providers', () => {
    const { container, rerender } = render(<ProviderLogo provider="openai" />);

    for (const [provider, brand] of Object.entries(PROVIDER_BRANDS)) {
      rerender(<ProviderLogo provider={provider} />);
      const logo = screen.getByLabelText(`${brand.label} logo`);

      expect(logo.tagName.toLowerCase()).toBe('svg');
      expect(container.querySelector('text')).not.toBeInTheDocument();
    }

    rerender(<ProviderLogo provider="unknown-provider" label="Unknown Provider" />);
    expect(screen.getByText('U')).toBeInTheDocument();
  });

  it('resolves Grok Build for the grok provider and harness (PAN-5078)', () => {
    expect(PROVIDER_BRANDS.grok.label).toBe('Grok Build');
    expect(HARNESS_BRANDS.grok.label).toBe('Grok Build');
    render(<HarnessLogo harness="grok" />);
    expect(screen.getByLabelText('Grok Build logo')).toBeInTheDocument();
  });

  it('resolves Antigravity for the antigravity harness with its own mark (PAN-5587)', () => {
    expect(HARNESS_BRANDS.antigravity.label).toBe('Antigravity');
    expect(HARNESS_BRANDS.antigravity.Icon).not.toBe(HARNESS_BRANDS.acp.Icon);
    render(<HarnessLogo harness="antigravity" />);
    expect(screen.getByLabelText('Antigravity logo')).toBeInTheDocument();
    const AntigravityIcon = HARNESS_BRANDS.antigravity.Icon;
    render(<AntigravityIcon />);
    expect(screen.getByLabelText('Antigravity harness mark')).toBeInTheDocument();
  });

  it('adds no antigravity provider brand: Antigravity is a harness for Google models (PAN-5587)', () => {
    expect(Object.keys(PROVIDER_BRANDS)).not.toContain('antigravity');
  });

  it('draws the GitHub mark in the text color and passes its props on', () => {
    const { container } = render(<GitHubIcon className="w-3 h-3" aria-hidden="true" />);
    const mark = container.querySelector('svg');
    expect(mark).toHaveAttribute('viewBox', '0 0 24 24');
    expect(mark).toHaveAttribute('fill', 'currentColor');
    expect(mark).toHaveAttribute('aria-hidden', 'true');
    expect(mark).toHaveClass('w-3', 'h-3');
    expect(mark?.querySelectorAll('path')).toHaveLength(1);
  });
});
