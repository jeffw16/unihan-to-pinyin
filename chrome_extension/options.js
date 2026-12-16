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

function setStatus(text, isError) {
  statusEl.textContent = text;
  statusEl.classList.toggle('error', Boolean(isError));
}

chrome.storage.sync.get('mode', (data) => {
  if (chrome.runtime.lastError || !data) {
    showMode(null);
    setStatus('Could not read settings', true);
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
      clearTimeout(timer);
      if (chrome.runtime.lastError) {
        // Keep the error visible and re-read storage so the radios show the real mode.
        setStatus('Could not save', true);
        chrome.storage.sync.get('mode', (data) => {
          if (chrome.runtime.lastError || !data) {
            showMode(null);
          } else {
            showMode(normalizeMode(data.mode));
          }
        });
        return;
      }
      setStatus('Saved', false);
      timer = setTimeout(() => { setStatus('', false); }, 1500);
    });
  });
}
