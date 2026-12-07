// PAN-6048 slow-test fixture: marks the page with the chrome.tabs id the worker sees for it, and
// with data-probe-menu="clicked" and a visible "Probe menu clicked" line when the context-menu item runs.
chrome.runtime.sendMessage({ type: 'tabId' }).then((answer) => {
  document.documentElement.dataset.probeTab = String(answer?.tabId ?? 'none');
});

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type !== 'menuClicked') return;
  document.documentElement.dataset.probeMenu = 'clicked';
  // A visible line in the page, so a person watching the stream sees the item ran.
  const line = document.createElement('p');
  line.id = 'probe-menu';
  line.textContent = 'Probe menu clicked';
  document.body.append(line);
});
