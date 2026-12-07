// PAN-6048 slow-test fixture worker. It counts onInstalled and onStartup in chrome.storage.local
// (D-9 normalization), adds one context-menu item that marks the page, tells a content script its
// tab id, and relays a native-messaging echo.
const bump = async (key) => {
  const current = (await chrome.storage.local.get(key))[key] ?? 0;
  await chrome.storage.local.set({ [key]: current + 1 });
};

chrome.runtime.onInstalled.addListener((details) => {
  void bump(`installed_${details.reason}`);
  chrome.contextMenus.create({ id: 'probe-item', title: 'Probe item', contexts: ['page'] });
});

// The context-menu item asks the page's content script to mark the page.
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'probe-item' && tab?.id !== undefined) void chrome.tabs.sendMessage(tab.id, { type: 'menuClicked' });
});

chrome.runtime.onStartup.addListener(() => {
  void bump('startup');
});

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message?.type === 'tabId') {
    reply({ tabId: sender.tab?.id ?? null });
    return false;
  }
  if (message?.type === 'native') {
    chrome.runtime
      .sendNativeMessage(message.host, { ping: message.ping })
      .then((answer) => reply({ answer }))
      .catch((error) => reply({ error: String(error?.message ?? error) }));
    return true;
  }
  return false;
});
