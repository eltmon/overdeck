import { describe, expect, it } from 'vitest';
import {
  renderErrorPage,
  renderLandingPage,
  renderPickerPage,
  renderReviewLoginPage,
} from '../../../../../services/mcp-relay/src/gateway/pages.ts';

const NONCE = 'n0nce';
const FLOW = '0123456789abcdef0123456789abcdef';

describe('gateway pages (PAN-6243 WI-12)', () => {
  it('escapes a hostile client name on the landing page', () => {
    const html = renderLandingPage({
      nonce: NONCE,
      clientName: '<script>alert(1)</script>',
      redirectHost: 'chatgpt.com',
      accountHref: 'https://account.overdeck.ai/auth/mcp-gateway?a=1&b=2',
      reviewHref: null,
    });
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt; wants to connect to one of your Overdeck machines through mcp.overdeck.ai.');
    expect(html).not.toContain('<script');
    expect(html).toContain('It will send you back to chatgpt.com.');
    expect(html).toContain('href="https://account.overdeck.ai/auth/mcp-gateway?a=1&amp;b=2">Continue with overdeck.ai</a>');
    expect(html).not.toContain('App reviewer sign-in');
    expect(html).toContain(`<style nonce="${NONCE}">`);
  });

  it('offers the reviewer sign-in when configured', () => {
    const html = renderLandingPage({ nonce: NONCE, clientName: 'App', redirectHost: 'h', accountHref: 'https://a', reviewHref: `/oauth/review-login?flow=${FLOW}` });
    expect(html).toContain(`<a href="/oauth/review-login?flow=${FLOW}">App reviewer sign-in</a>`);
  });

  it('lists machines with the first checked', () => {
    const html = renderPickerPage({
      nonce: NONCE,
      flowId: FLOW,
      machines: [
        { label: 'Desk <1>', hostLabel: 'abcdefghijk2' },
        { label: 'Laptop', hostLabel: 'bbcdefghijk2' },
      ],
      notice: 'That machine is no longer reachable through mcp.overdeck.ai.',
    });
    expect(html).toContain('Choose the machine to connect');
    expect(html).toContain('<input type="radio" name="machine" value="abcdefghijk2" checked> Desk &lt;1&gt; (abcdefghijk2)');
    expect(html).toContain('<input type="radio" name="machine" value="bbcdefghijk2"> Laptop (bbcdefghijk2)');
    expect(html).toContain(`<input type="hidden" name="flow" value="${FLOW}">`);
    expect(html).toContain('<form method="post" action="/oauth/pick">');
    expect(html).toContain('overdeck.ai can read the MCP traffic of this connection.');
    expect(html.indexOf('no longer reachable')).toBeLessThan(html.indexOf('type="radio"'));
    expect(html).not.toContain('<script');
  });

  it('explains an empty picker and links Check again', () => {
    const html = renderPickerPage({ nonce: NONCE, flowId: FLOW, machines: [], notice: null });
    expect(html).toContain('No machine of yours is reachable through mcp.overdeck.ai.');
    expect(html).toContain(`<a class="button" href="/oauth/pick?flow=${FLOW}">Check again</a>`);
    expect(html).not.toContain('<form');
  });

  it('renders the reviewer form and the error page', () => {
    const form = renderReviewLoginPage({ nonce: NONCE, flowId: FLOW, error: 'Wrong username or password.' });
    expect(form).toContain('<form method="post" action="/oauth/review-login">');
    expect(form).toContain('type="password" name="password"');
    expect(form).toContain('Wrong username or password.');
    expect(form).not.toContain('<script');
    const error = renderErrorPage({ nonce: NONCE, message: 'This sign-in expired <now>.' });
    expect(error).toContain('<title>Sign in to Overdeck</title>');
    expect(error).toContain('This sign-in expired &lt;now&gt;.');
    expect(error).not.toContain('<script');
  });
});
