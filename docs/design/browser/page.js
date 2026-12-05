// The sample web page shown inside the browser pane (PRD §5 D-6): a fictional
// "Acme Shop admin" app, deliberately unlike Overdeck so the operator never
// mistakes the page for the dashboard. Every value is sample data from
// fixtures.js. Styled only with the --site-* custom properties.
//
// Mock.page.render(root, pageId) appends the page ('orders' | 'checkout' |
// 'signin') to root and returns the page element. Every element Design Mode can
// target carries data-el="<id>" and a class named after it, so Design Mode
// labels read tag.class (for example button.checkout-btn).
// In Design Mode (root or an ancestor has data-design="on") the page's own
// links are inert: they carry no data-go or data-toast, so a click selects
// instead of navigating.
(function () {
  'use strict';

  var ui = Mock.ui;
  var esc = ui.esc;

  var CSS = [
    '.site { min-height: 100%; container-type: inline-size; background: var(--site-bg); color: var(--site-ink); font-family: var(--site-font); font-size: 14px; line-height: 1.5; }',
    '.site a { color: inherit; text-decoration: none; }',
    '.site-nav { display: flex; align-items: center; gap: 18px; height: 48px; padding: 0 20px; background: var(--site-nav-bg); color: var(--site-nav-ink); }',
    '.site-brand { display: flex; align-items: center; gap: 8px; font-size: 16px; font-weight: 600; letter-spacing: 0.01em; }',
    '.site-logo { display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; border-radius: 4px; background: var(--site-brand); color: var(--site-brand-ink); font-size: 13px; }',
    '.site-nav-links { display: flex; gap: 16px; font-size: 13.5px; }',
    '.site-nav-links a { opacity: 0.82; }',
    '.site-nav-links a[aria-current="page"] { opacity: 1; text-decoration: underline; text-underline-offset: 6px; }',
    '.site-nav-user { margin-left: auto; font-size: 13px; opacity: 0.82; }',
    '.site-main { padding: 20px; }',
    '.site-title { margin: 0 0 4px; font-size: 24px; font-weight: 500; }',
    '.site-sub { margin: 0 0 16px; color: var(--site-muted); font-size: 13px; }',
    '.site-btn { display: inline-flex; align-items: center; gap: 6px; height: 34px; padding: 0 14px; border: 1px solid var(--site-border); border-radius: 4px; background: var(--site-surface); color: var(--site-ink); font-family: var(--site-font); font-size: 13.5px; cursor: pointer; }',
    '.site-btn-brand { border-color: var(--site-brand); background: var(--site-brand); color: var(--site-brand-ink); }',
    '.site-btn-danger { border-color: var(--site-danger); color: var(--site-danger); }',
    '.orders-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 14px; }',
    '.status-select { display: inline-flex; align-items: center; gap: 10px; height: 34px; padding: 0 10px; border: 1px solid var(--site-border); border-radius: 4px; background: var(--site-surface); color: var(--site-ink); font-family: var(--site-font); font-size: 13.5px; cursor: pointer; }',
    '.status-select .caret { color: var(--site-muted); font-size: 11px; }',
    '.orders-grid { display: grid; grid-template-columns: minmax(0, 1fr) 260px; gap: 20px; align-items: start; }',
    '.orders-table { width: 100%; border-collapse: collapse; background: var(--site-surface); border: 1px solid var(--site-border); font-size: 13.5px; }',
    '.orders-table th, .orders-table td { padding: 8px 10px; text-align: left; border-bottom: 1px solid var(--site-border); white-space: nowrap; }',
    '.orders-header th { background: var(--site-row-alt); color: var(--site-muted); font-weight: 500; font-size: 12px; text-transform: uppercase; letter-spacing: 0.06em; }',
    '.orders-table tbody tr:nth-child(even) td { background: var(--site-row-alt); }',
    '.orders-table td.total { text-align: right; font-variant-numeric: tabular-nums; }',
    '.order-status { color: var(--site-accent); }',
    '.order-status.is-pending { color: var(--site-brand); }',
    '.order-status.is-refunded { color: var(--site-muted); }',
    '.cart-col { display: flex; flex-direction: column; }',
    '.cart-summary { padding: 14px 16px 16px; border: 1px solid var(--site-border); border-radius: 6px; background: var(--site-surface); }',
    '.cart-summary h2 { margin: 0 0 10px; font-size: 16px; font-weight: 500; }',
    '.cart-line { display: flex; justify-content: space-between; padding: 3px 0; font-size: 13.5px; color: var(--site-muted); }',
    '.cart-line.is-total { margin-top: 6px; padding-top: 8px; border-top: 1px solid var(--site-border); color: var(--site-ink); font-weight: 600; }',
    /* The bug ACME-42 fixes: the button touches the card (no gap) and sits 12px left of its edge. */
    '.checkout-btn { align-self: flex-start; margin: 0 0 0 -12px; height: 38px; padding: 0 22px; border: 1px solid var(--site-brand); border-radius: 4px; background: var(--site-brand); color: var(--site-brand-ink); font-family: var(--site-font); font-size: 14px; cursor: pointer; position: relative; }',
    '.checkout-form { display: grid; grid-template-columns: minmax(0, 1fr) 260px; gap: 20px; align-items: start; }',
    '.site-card { padding: 16px; border: 1px solid var(--site-border); border-radius: 6px; background: var(--site-surface); }',
    '.site-card h2 { margin: 0 0 12px; font-size: 16px; font-weight: 500; }',
    '.site-field { display: flex; flex-direction: column; gap: 4px; margin-bottom: 12px; font-size: 13px; color: var(--site-muted); }',
    '.site-input { display: flex; align-items: center; height: 36px; padding: 0 10px; border: 1px solid var(--site-border); border-radius: 4px; background: var(--site-surface); color: var(--site-ink); font-size: 14px; }',
    '.site-row { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }',
    '.signin-wrap { display: flex; justify-content: center; padding: 48px 20px; }',
    '.signin-card { width: 360px; padding: 24px; border: 1px solid var(--site-border); border-radius: 8px; background: var(--site-surface); }',
    '.signin-card h1 { margin: 0 0 4px; font-size: 22px; font-weight: 500; }',
    '.signin-card p { margin: 0 0 18px; color: var(--site-muted); font-size: 13px; }',
    '.signin-submit { width: 100%; justify-content: center; height: 38px; margin-top: 4px; }',
    '.signin-or { margin: 14px 0; text-align: center; color: var(--site-muted); font-size: 12px; }',
    '.signin-passkey { width: 100%; justify-content: center; height: 38px; }',
    '.site-foot { display: flex; gap: 14px; padding: 14px 20px 20px; color: var(--site-muted); font-size: 12.5px; }',
    /* Phone-width layout (the device toolbar frames the page at 375 px). */
    '@container (max-width: 640px) { .site-nav-links, .site-nav-user { display: none; } .orders-grid, .checkout-form { grid-template-columns: minmax(0, 1fr); } .orders-table th:nth-child(3), .orders-table td:nth-child(3) { display: none; } .checkout-btn { margin: 12px 0 0; align-self: stretch; } }',
  ].join('\n');

  function isDesign(root) {
    return Boolean(root.closest && root.closest('[data-design="on"]'));
  }

  // Navigation attributes for a page control; empty in Design Mode.
  function nav(design, go, toastText) {
    if (design) return '';
    if (go) return ' data-go="' + esc(go) + '"';
    if (toastText) return ' data-toast="' + esc(toastText) + '"';
    return '';
  }

  function siteNav(fx, current, design) {
    var links = [
      ['Orders', 'orders'],
      ['Customers', null],
      ['Checkout', 'checkout'],
      ['Admin', 'admin'],
    ];
    return (
      '<header class="site-nav">' +
        '<span class="site-brand"><span class="site-logo" aria-hidden="true">A</span>Acme Shop</span>' +
        '<nav class="site-nav-links" aria-label="Site">' +
          links
            .map(function (l) {
              var attrs = l[1] === 'admin' ? nav(design, 'pane.prompt-auth') : nav(design, null, 'Sample page: ' + l[0] + ' is not part of the mockup');
              return '<a href="#"' + (l[1] === current ? ' aria-current="page"' : '') + attrs + '>' + l[0] + '</a>';
            })
            .join('') +
        '</nav>' +
        '<span class="site-nav-user">' + esc(fx.signin.email) + '</span>' +
      '</header>'
    );
  }

  function ordersPage(fx, design) {
    var rows = fx.orders
      .map(function (o) {
        var cls = o.status === 'Pending' ? ' is-pending' : o.status === 'Refunded' ? ' is-refunded' : '';
        return (
          '<tr><td>' + esc(o.id) + '</td><td>' + esc(o.customer) + '</td><td>' + esc(o.date) + '</td>' +
          '<td><span class="order-status' + cls + '">' + esc(o.status) + '</span></td><td class="total">' + esc(o.total) + '</td></tr>'
        );
      })
      .join('');
    var cart = fx.cart;
    return (
      siteNav(fx, 'orders', design) +
      '<main class="site-main">' +
        '<h1 class="site-title">Orders</h1>' +
        '<p class="site-sub">' + fx.orders.length + ' orders this week · 1 waiting at checkout</p>' +
        '<div class="orders-toolbar">' +
          '<button type="button" class="status-select" data-el="status-select" aria-haspopup="listbox"' + nav(design, 'pane.prompt-select') + '>Status: All <span class="caret" aria-hidden="true">▼</span></button>' +
          '<button type="button" class="site-btn scan-barcode" data-el="scan-barcode"' + nav(design, 'pane.permission') + '>Scan barcode</button>' +
          '<button type="button" class="site-btn site-btn-danger delete-order" data-el="delete-order"' + nav(design, 'pane.prompt-dialog') + '>Delete order</button>' +
        '</div>' +
        '<div class="orders-grid">' +
          '<table class="orders-table" data-el="orders-table">' +
            '<thead class="orders-header" data-el="orders-header"><tr><th>Order</th><th>Customer</th><th>Date</th><th>Status</th><th>Total</th></tr></thead>' +
            '<tbody>' + rows + '</tbody>' +
          '</table>' +
          '<div class="cart-col">' +
            '<div class="cart-summary" data-el="cart-summary">' +
              '<h2>Order ' + esc(fx.orders[0].id) + '</h2>' +
              '<div class="cart-line"><span>' + cart.items + ' items</span><span>' + esc(cart.subtotal) + '</span></div>' +
              '<div class="cart-line"><span>Shipping</span><span>' + esc(cart.shipping) + '</span></div>' +
              '<div class="cart-line is-total"><span>Total</span><span>' + esc(cart.total) + '</span></div>' +
            '</div>' +
            '<button type="button" class="checkout-btn" data-el="checkout-btn"' + nav(design, null, 'Sample page: Checkout opens the Checkout tab') + '>Checkout</button>' +
          '</div>' +
        '</div>' +
      '</main>' +
      '<footer class="site-foot"><span>Acme Shop admin</span><a href="#"' + nav(design, null, 'Sample page: not part of the mockup') + '>Checkout settings</a><a href="#"' + nav(design, null, 'Sample page: not part of the mockup') + '>Checkout help</a></footer>'
    );
  }

  function checkoutPage(fx, design) {
    var cart = fx.cart;
    return (
      siteNav(fx, 'checkout', design) +
      '<main class="site-main">' +
        '<h1 class="site-title">Checkout</h1>' +
        '<p class="site-sub">Order ' + esc(fx.orders[0].id) + ' · ' + esc(fx.orders[0].customer) + '</p>' +
        '<div class="checkout-form">' +
          '<div class="site-card">' +
            '<h2>Shipping</h2>' +
            '<div class="site-field">Full name<span class="site-input">' + esc(fx.orders[0].customer) + '</span></div>' +
            '<div class="site-field">Street address<span class="site-input">12 Sample Lane</span></div>' +
            '<div class="site-row">' +
              '<div class="site-field">City<span class="site-input">Springfield</span></div>' +
              '<div class="site-field">Postal code<span class="site-input">00000</span></div>' +
            '</div>' +
            '<h2>Payment</h2>' +
            '<div class="site-field">Card<span class="site-input">•••• •••• •••• 4242</span></div>' +
          '</div>' +
          '<div class="cart-col">' +
            '<div class="site-card">' +
              '<h2>Summary</h2>' +
              '<div class="cart-line"><span>' + cart.items + ' items</span><span>' + esc(cart.subtotal) + '</span></div>' +
              '<div class="cart-line"><span>Shipping</span><span>' + esc(cart.shipping) + '</span></div>' +
              '<div class="cart-line is-total"><span>Total</span><span>' + esc(cart.total) + '</span></div>' +
            '</div>' +
            '<button type="button" class="site-btn site-btn-brand" style="margin-top:12px"' + nav(design, null, 'Sample page: the agent is filling this form') + '>Place order</button>' +
          '</div>' +
        '</div>' +
      '</main>'
    );
  }

  function signinPage(fx, design) {
    return (
      siteNav(fx, 'signin', design) +
      '<div class="signin-wrap">' +
        '<form class="signin-card" onsubmit="return false">' +
          '<h1>Sign in</h1>' +
          '<p>Acme Shop admin · staff accounts only</p>' +
          '<div class="site-field">Email<span class="site-input signin-email" data-el="signin-email">' + esc(fx.signin.email) + '</span></div>' +
          '<div class="site-field">Password<span class="site-input signin-password" data-el="signin-password">••••••••</span></div>' +
          '<button type="button" class="site-btn site-btn-brand signin-submit" data-el="signin-submit"' + nav(design, 'pane.password-save') + '>Sign in</button>' +
          '<div class="signin-or">or</div>' +
          '<button type="button" class="site-btn signin-passkey" data-el="signin-passkey"' + nav(design, 'pane.passkey-banner') + '>Sign in with a passkey</button>' +
        '</form>' +
      '</div>'
    );
  }

  var PAGES = { orders: ordersPage, checkout: checkoutPage, signin: signinPage };

  Mock.page = {
    render: function (root, pageId) {
      var draw = PAGES[pageId];
      if (!draw) {
        console.error('Mock.page.render: unknown page "' + pageId + '"');
        return null;
      }
      ui.style('page', CSS);
      var site = ui.el('<div class="site" data-page="' + pageId + '"></div>');
      root.appendChild(site);
      site.innerHTML = draw(Mock.fixtures(), isDesign(root));
      return site;
    },
  };
})();
