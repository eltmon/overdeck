// PAN-6048 slow-test fixture popup: a counter button and an input, mirrored into chrome.storage.local
// so the test reads them from the worker.
const button = document.getElementById('count');
const input = document.getElementById('text');
button.addEventListener('click', () => {
  button.textContent = String(Number(button.textContent) + 1);
  void chrome.storage.local.set({ popupCount: button.textContent });
});
input.addEventListener('input', () => {
  void chrome.storage.local.set({ popupText: input.value });
});
