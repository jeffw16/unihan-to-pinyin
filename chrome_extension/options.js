const DEFAULT_MODE = 2;
const statusEl = document.getElementById('status');
const radios = document.querySelectorAll('input[name="mode"]');
let timer = null;

function showMode(mode) {
  for (const r of radios) r.checked = Number(r.value) === mode;
}

function normalizeMode(m) {
  return m === 0 || m === 1 || m === 2 ? m : DEFAULT_MODE;
}

chrome.storage.sync.get('mode', (data) => {
  if (chrome.runtime.lastError || !data) {
    showMode(DEFAULT_MODE);
    return;
  }
  showMode(normalizeMode(data.mode));
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'sync' || !changes.mode) return;
  showMode(normalizeMode(changes.mode.newValue));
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
