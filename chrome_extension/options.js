const DEFAULT_MODE = 2;
const statusEl = document.getElementById('status');
const radios = document.querySelectorAll('input[name="mode"]');
let timer = null;

function showMode(mode) {
  for (const r of radios) r.checked = Number(r.value) === mode;
}

chrome.storage.sync.get('mode', (data) => {
  const m = data.mode;
  showMode(m === 0 || m === 1 || m === 2 ? m : DEFAULT_MODE);
});

for (const r of radios) {
  r.addEventListener('change', () => {
    chrome.storage.sync.set({ mode: Number(r.value) }, () => {
      statusEl.textContent = chrome.runtime.lastError ? 'Could not save' : 'Saved';
      clearTimeout(timer);
      timer = setTimeout(() => { statusEl.textContent = ''; }, 1500);
    });
  });
}
