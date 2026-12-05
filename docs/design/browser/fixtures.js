// Sample data for the PAN-6036 browser mockup (PRD D-7). Every value here is
// invented: no real cookies, passwords, tokens or personal data. Password
// values are never stored; the UI renders them as ••••••••.
// Order ids carry no leading "#" so color-value greps never match them.
window.MOCK_FIXTURES = {
  machine: { name: 'workstation' },
  linkedMachines: [{ name: 'laptop', status: 'online' }],

  projects: [
    { key: 'acme-shop', name: 'acme-shop', sample: true },
    { key: 'overdeck', name: 'overdeck' },
  ],
  project: 'acme-shop',

  issue: {
    id: 'ACME-42',
    title: 'Checkout button misaligned',
    workspace: 'feature-acme-42',
    branch: 'feature/acme-42',
    agent: { role: 'work', status: 'running', label: 'ACME-42 · work' },
  },

  conversations: [
    { id: 'fix-checkout', title: 'Fix checkout layout', status: 'running', model: 'Opus', issue: 'ACME-42' },
    { id: 'orders-polish', title: 'Orders page polish', status: 'idle', model: 'Sonnet', issue: null },
  ],

  // The sample site served by the ACME-42 workspace stack.
  site: {
    name: 'Acme Shop admin',
    host: 'feature-acme-42.acme.localhost',
    origin: 'https://feature-acme-42.acme.localhost',
  },

  // Browser tabs owned by the feature-acme-42 workspace.
  ownerScope: 'feature-acme-42',
  tabs: [
    { id: 'orders', title: 'Orders', page: 'orders', url: 'https://feature-acme-42.acme.localhost/orders', driver: 'human', active: true },
    { id: 'checkout', title: 'Checkout', page: 'checkout', url: 'https://feature-acme-42.acme.localhost/checkout', driver: 'agent', agent: 'ACME-42 · work' },
    { id: 'signin', title: 'Sign in', page: 'signin', url: 'https://feature-acme-42.acme.localhost/signin', driver: 'human', loading: true },
  ],

  history: [
    { group: 'Today', time: '14:32', title: 'Orders · Acme Shop admin', url: 'https://feature-acme-42.acme.localhost/orders' },
    { group: 'Today', time: '14:30', title: 'Checkout · Acme Shop admin', url: 'https://feature-acme-42.acme.localhost/checkout' },
    { group: 'Today', time: '14:12', title: 'Sign in · Acme Shop admin', url: 'https://feature-acme-42.acme.localhost/signin' },
    { group: 'Today', time: '13:58', title: 'Storybook · Button', url: 'http://localhost:6006/?path=/story/button--primary' },
    { group: 'Today', time: '11:05', title: 'Staging · Acme Shop admin', url: 'https://staging.acme.test/orders' },
    { group: 'Yesterday', time: '17:41', title: 'Order 1042 · Acme Shop admin', url: 'https://feature-acme-42.acme.localhost/orders/1042' },
    { group: 'Yesterday', time: '16:20', title: 'Checkout settings · Acme Shop admin', url: 'https://feature-acme-42.acme.localhost/settings/checkout' },
    { group: 'Yesterday', time: '09:14', title: 'Customers · Acme Shop admin', url: 'https://feature-acme-42.acme.localhost/customers' },
  ],

  devServers: [
    { name: 'web', port: 5173, status: 'running', machine: 'workstation', url: 'http://localhost:5173' },
    { name: 'api', port: 8080, status: 'stopped', machine: 'workstation', url: 'http://localhost:8080' },
    { name: 'storybook', port: 6006, status: 'running', machine: 'workstation', url: 'http://localhost:6006' },
    { name: 'web', port: 3000, status: 'running', machine: 'laptop', url: 'http://localhost:3000' },
  ],

  recentPages: [
    { title: 'Orders · Acme Shop admin', url: 'https://feature-acme-42.acme.localhost/orders', when: '2 min ago' },
    { title: 'Staging · Acme Shop admin', url: 'https://staging.acme.test/orders', when: '3 h ago' },
    { title: 'Storybook · Button', url: 'http://localhost:6006/?path=/story/button--primary', when: '35 min ago' },
  ],

  omnibox: {
    query: 'check',
    suggestions: [
      { kind: 'tab', title: 'Checkout · Acme Shop admin', url: 'https://feature-acme-42.acme.localhost/checkout', hint: 'Switch to tab' },
      { kind: 'history', title: 'Checkout settings · Acme Shop admin', url: 'https://feature-acme-42.acme.localhost/settings/checkout' },
      { kind: 'history', title: 'Order 1042 · Acme Shop admin', url: 'https://feature-acme-42.acme.localhost/orders/1042' },
      { kind: 'history', title: 'Staging · Acme Shop admin', url: 'https://staging.acme.test/orders' },
      { kind: 'server', title: 'web', url: 'http://localhost:5173', hint: 'Dev server · :5173' },
      { kind: 'server', title: 'storybook', url: 'http://localhost:6006', hint: 'Dev server · :6006' },
      { kind: 'server', title: 'web on laptop', url: 'http://localhost:3000', hint: 'Dev server · laptop · :3000' },
      { kind: 'search', title: 'Search DuckDuckGo for "check"', url: '' },
    ],
  },

  // Detected desktop browsers and their profiles, per OS control value.
  browsers: {
    linux: [
      { browser: 'Chrome', profile: 'Default', cookies: 1204, selectable: true },
      { browser: 'Chrome', profile: 'Work', cookies: 388, selectable: true },
      { browser: 'Brave', profile: 'Default', cookies: 77, selectable: true },
      { browser: 'Firefox', profile: 'default-release', cookies: 640, selectable: true },
    ],
    mac: [
      { browser: 'Chrome', profile: 'Default', cookies: 1204, selectable: true },
      { browser: 'Arc', profile: 'Default', cookies: 512, selectable: true },
      { browser: 'Safari', profile: 'Default', cookies: 903, selectable: true, needsFullDiskAccess: true },
      { browser: 'Firefox', profile: 'default-release', cookies: 640, selectable: true },
    ],
    win: [
      { browser: 'Chrome', profile: 'Default', cookies: 1204, selectable: false, reason: 'Chrome 127 and later lock cookies with an app-bound key' },
      { browser: 'Edge', profile: 'Default', cookies: 455, selectable: false, reason: 'Chrome 127 and later lock cookies with an app-bound key' },
      { browser: 'Firefox', profile: 'default-release', cookies: 640, selectable: true },
    ],
  },

  profiles: [
    { id: 'default', name: 'Default', kind: 'persistent', cookies: 2341, source: 'Built in', builtIn: true },
    { id: 'incognito', name: 'Incognito', kind: 'ephemeral', cookies: 0, source: 'Built in · cleared when the last tab closes', builtIn: true },
    { id: 'acme-staging', name: 'ACME staging', kind: 'imported', cookies: 388, source: 'Imported from Chrome · Work' },
    { id: 'feature-acme-42', name: 'feature-acme-42', kind: 'managed', cookies: 54, source: 'Managed for workspace feature-acme-42' },
  ],
  activeProfile: 'default',

  passwords: [
    { site: 'feature-acme-42.acme.localhost', username: 'admin@acme.test', lastUsed: 'Today' },
    { site: 'staging.acme.test', username: 'qa@acme.test', lastUsed: 'Yesterday' },
    { site: 'shop.acme.test', username: 'support@acme.test', lastUsed: '12 days ago' },
  ],

  sitePermissions: [
    { site: 'feature-acme-42.acme.localhost', camera: 'Allow', microphone: 'Ask', location: 'Ask', notifications: 'Block', clipboard: 'Allow', zoom: '100%', appearance: 'System' },
    { site: 'staging.acme.test', camera: 'Ask', microphone: 'Ask', location: 'Block', notifications: 'Block', clipboard: 'Ask', zoom: '110%', appearance: 'Light' },
    { site: 'localhost:6006', camera: 'Ask', microphone: 'Ask', location: 'Ask', notifications: 'Ask', clipboard: 'Allow', zoom: '90%', appearance: 'Dark' },
  ],

  certificates: [
    {
      host: 'staging.acme.test',
      issuer: 'Acme Staging CA',
      subject: 'CN=staging.acme.test',
      validFrom: '2026-09-01',
      validTo: '2027-09-01',
      profile: 'Default',
    },
  ],

  downloads: [
    { name: 'orders-2026-12-04.csv', size: '18 kB', when: '2 min ago' },
    { name: 'invoice-1042.pdf', size: '214 kB', when: '1 h ago' },
  ],

  engine: {
    version: 'Chromium 1243',
    mode: 'headless',
    status: 'ready',
    setupCommand: 'pan browser setup',
    tabs: { open: 3, max: 32, agentOpen: 1, agentMax: 8 },
  },

  stream: { latencyMs: 42 },

  cookieImport: {
    source: { browser: 'Chrome', profile: 'Default' },
    target: 'ACME staging',
    total: 1204,
    imported: 1187,
    skippedGoogle: 12,
    skippedInvalid: 5,
    lastImport: 'Imported 388 cookies from Chrome · Work into ACME staging on 2026-12-02',
    domains: [
      'acme.test', 'staging.acme.test', 'shop.acme.test', 'feature-acme-42.acme.localhost',
      'github.com', 'gitlab.com', 'linear.app', 'figma.com',
      'stripe.com', 'sentry.io', 'vercel.com', 'npmjs.com',
    ],
    moreDomains: 40,
    skippedDomains: [
      'accounts.google.com', 'google.com', 'mail.google.com', 'docs.google.com',
      'drive.google.com', 'calendar.google.com', 'youtube.com', 'myaccount.google.com',
      'meet.google.com', 'play.google.com', 'photos.google.com', 'chat.google.com',
      'broken-expiry.example', 'bad-domain.invalid', 'empty-name.example', 'oversize.example', 'partitioned.example',
    ],
  },

  // Design Mode notes (design-mode.js draws them; send.js sends them).
  notes: [
    {
      n: 1,
      intent: 'Change',
      priority: 'Blocking',
      targets: ['button.checkout-btn', 'div.cart-summary'],
      els: ['checkout-btn', 'cart-summary'],
      selector: 'main .cart-col > button.checkout-btn',
      source: 'src/pages/OrdersPage.tsx:88',
      comment: 'Line the Checkout button up with the summary card: same left edge, 12px gap above it.',
    },
    {
      n: 2,
      intent: 'Change',
      priority: 'Important',
      targets: ['div.cart-summary'],
      els: ['cart-summary'],
      selector: 'main .cart-col > div.cart-summary',
      source: 'src/components/CartSummary.tsx:14',
      comment: 'Give the summary card the same 16px padding as the table cells.',
    },
    {
      n: 3,
      intent: 'Question',
      priority: 'Suggestion',
      targets: ['button.status-select'],
      els: ['status-select'],
      selector: 'main .orders-toolbar > button.status-select',
      source: 'src/pages/OrdersPage.tsx:41',
      comment: 'Should Status remember the last filter between visits?',
    },
  ],

  // The sample site's data (page.js).
  orders: [
    { id: '1042', customer: 'Dana Whitfield', total: '$184.20', status: 'Pending', date: '2026-12-04' },
    { id: '1041', customer: 'Marcus Lee', total: '$62.00', status: 'Paid', date: '2026-12-04' },
    { id: '1040', customer: 'Priya Natarajan', total: '$310.75', status: 'Shipped', date: '2026-12-03' },
    { id: '1039', customer: 'Tomás Ortega', total: '$45.99', status: 'Paid', date: '2026-12-03' },
    { id: '1038', customer: 'Hannah Brooks', total: '$129.00', status: 'Refunded', date: '2026-12-02' },
    { id: '1037', customer: 'Kenji Watanabe', total: '$88.40', status: 'Shipped', date: '2026-12-02' },
  ],
  orderStatuses: ['All', 'Pending', 'Paid', 'Shipped', 'Refunded'],
  cart: { items: 3, subtotal: '$171.20', shipping: '$13.00', total: '$184.20' },
  signin: { email: 'admin@acme.test' },
};
