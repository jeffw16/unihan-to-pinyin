// Service worker: loads the pinyin data and answers lookups from content scripts.
// The worker can be stopped at any time, so the data is reloaded lazily on wake.
let dataPromise = null;

function loadData() {
  if (!dataPromise) {
    dataPromise = fetch(chrome.runtime.getURL('data/hanzi_to_pinyin.json'))
      .then((r) => r.json())
      .catch((err) => {
        dataPromise = null; // allow retry on next request
        throw err;
      });
  }
  return dataPromise;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'lookup' || !Array.isArray(msg.chars)) {
    return false;
  }
  loadData()
    .then((data) => {
      const result = {};
      for (const c of msg.chars) {
        if (typeof c === 'string' && Object.prototype.hasOwnProperty.call(data, c)) {
          result[c] = data[c];
        }
      }
      sendResponse({ ok: true, result });
    })
    .catch((err) => {
      sendResponse({ ok: false, error: String(err) });
    });
  return true; // keep the channel open for the async response
});
