(() => {
  'use strict';
  if (window.__h2pLoaded) return;
  window.__h2pLoaded = true;

  const TAG = 'H2P-S';
  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION',
    'TITLE', 'CODE', 'PRE', 'SVG', 'MATH', 'RUBY', 'RT', 'RP', 'H2P-S', 'H2P-O',
  ]);
  const ORIG_TAG = 'H2P-O'; // hidden holder of the page's own Text node
  // CJK Unified Ideographs, Extensions A-I, and Compatibility Ideographs.
  const CJK_CHAR = /[㐀-䶿一-鿿豈-﫿\u{20000}-\u{323AF}]/u;
  const CJK_TEST = new RegExp(CJK_CHAR.source, 'u');
  const CJK_ANY = new RegExp(CJK_CHAR.source, 'gu');

  const DEFAULT_MODE = 2;
  const MODE_KEY = 'mode';

  let mode = DEFAULT_MODE;
  let stopped = false;
  let generation = 0; // bumps on every mode change to cancel stale work
  const cache = new Map(); // char -> pinyin string (only chars with a mapping)
  const missing = new Set(); // chars known to have no mapping
  let observer = null;
  let pending = new Set(); // roots to scan
  let throttleTimer = null;
  let retryTimer = null;
  let retryCount = 0;
  const RETRY_DELAYS = [500, 2000];
  let working = false;

  function stop() {
    stopped = true;
    if (observer) observer.disconnect();
    clearTimeout(throttleTimer);
    clearTimeout(retryTimer);
    throttleTimer = retryTimer = null;
  }

  function safeSend(message) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(message, (resp) => {
          if (chrome.runtime.lastError) {
            const m = String(chrome.runtime.lastError.message || '');
            // Only a dead extension context ends the script; worker restarts,
            // closed ports etc. are transient and retried by the caller.
            if (/context invalidated/i.test(m)) stop();
            resolve(null);
          } else {
            resolve(resp);
          }
        });
      } catch (e) {
        if (/context invalidated/i.test(String((e && e.message) || e))) stop();
        resolve(null);
      }
    });
  }

  const idle = window.requestIdleCallback
    ? (fn) => window.requestIdleCallback(fn, { timeout: 500 })
    : (fn) => setTimeout(() => fn({ timeRemaining: () => 8 }), 1);

  function isEditableAttr(el) {
    const ce = el.getAttribute('contenteditable');
    if (ce === null) return false;
    const v = ce.toLowerCase();
    return v !== 'false' && v !== 'inherit';
  }

  // Attribute checks only: reading isContentEditable forces style recalcs.
  function isSkippedElement(el) {
    if (document.designMode === 'on') return true;
    for (let e = el; e; e = e.parentElement) {
      if (SKIP_TAGS.has(e.tagName.toUpperCase())) return true;
      if (isEditableAttr(e)) return true;
    }
    return false;
  }

  function originalNodeOf(wrapper) {
    const o = wrapper.firstElementChild;
    return o && o.tagName.toUpperCase() === ORIG_TAG ? o : null;
  }

  function collectTextNodes(root) {
    const out = [];
    if (root.nodeType === Node.ELEMENT_NODE && root.tagName.toUpperCase() === TAG) {
      // A wrapper queued for re-rendering: its kept Text node is the work item.
      const o = originalNodeOf(root);
      if (o && o.firstChild && o.firstChild.nodeType === Node.TEXT_NODE) out.push(o.firstChild);
      return out;
    }
    const start = root.nodeType === Node.TEXT_NODE ? root.parentElement : root;
    if (!start || isSkippedElement(start.nodeType === 1 ? start : start.parentElement)) {
      return out;
    }
    if (root.nodeType === Node.TEXT_NODE) {
      if (CJK_TEST.test(root.nodeValue)) out.push(root);
      return out;
    }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
      acceptNode(n) {
        if (n.nodeType === Node.ELEMENT_NODE) {
          if (SKIP_TAGS.has(n.tagName.toUpperCase())) return NodeFilter.FILTER_REJECT;
          if (isEditableAttr(n)) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_SKIP;
        }
        return CJK_TEST.test(n.nodeValue) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      },
    });
    let n;
    while ((n = walker.nextNode())) out.push(n);
    return out;
  }

  async function ensureMappings(chars) {
    const need = [];
    for (const c of chars) {
      if (!cache.has(c) && !missing.has(c)) need.push(c);
    }
    if (!need.length) return true;
    const resp = await safeSend({ type: 'lookup', chars: need });
    if (!resp || !resp.ok) return false;
    for (const c of need) {
      if (Object.prototype.hasOwnProperty.call(resp.result, c)) cache.set(c, resp.result[c]);
      else missing.add(c);
    }
    return true;
  }

  function buildFragment(text) {
    const frag = document.createDocumentFragment();
    let plain = '';
    let ruby = null;
    const flushPlain = () => {
      if (plain) { frag.appendChild(document.createTextNode(plain)); plain = ''; }
    };
    const flushRuby = () => { if (ruby) { frag.appendChild(ruby); ruby = null; } };
    for (const ch of text) {
      const full = cache.get(ch);
      if (full === undefined) {
        flushRuby();
        plain += ch;
        continue;
      }
      const readings = full.split(/\s+/);
      if (mode === 0) {
        flushPlain();
        const span = document.createElement('span');
        span.textContent = readings[0] + ' ';
        if (readings.length > 1) span.title = full;
        frag.appendChild(span);
      } else {
        flushPlain();
        if (!ruby) ruby = document.createElement('ruby');
        const base = document.createElement('span');
        base.textContent = ch;
        if (readings.length > 1) base.title = full;
        ruby.appendChild(base);
        const rt = document.createElement('rt');
        rt.textContent = readings[0];
        ruby.appendChild(rt);
      }
    }
    flushRuby();
    flushPlain();
    return frag;
  }

  // <h2p-s><h2p-o>[page's Text node, hidden]</h2p-o> ...rendered ruby/spans...</h2p-s>
  // The page's own Text node stays alive inside h2p-o so frameworks holding a
  // reference keep working; the visible part is re-rendered from it.
  function annotateNode(node) {
    const parent = node.parentNode;
    if (!parent) return;
    const wrapper = document.createElement('h2p-s');
    const holder = document.createElement('h2p-o');
    parent.insertBefore(wrapper, node);
    holder.appendChild(node);
    wrapper.appendChild(holder);
    wrapper.appendChild(buildFragment(node.nodeValue));
  }

  function renderWrapper(wrapper) {
    const holder = originalNodeOf(wrapper);
    if (!holder || !holder.firstChild) return;
    while (holder.nextSibling) wrapper.removeChild(holder.nextSibling);
    wrapper.appendChild(buildFragment(holder.firstChild.nodeValue));
  }

  // Put the page's own Text node back in place of the wrapper. A cloned or
  // re-serialized wrapper has no registry entry; its hidden child's text is
  // the source of truth, so every h2p-s is restorable.
  function unwrap(w) {
    if (!w.parentNode) return;
    const holder = originalNodeOf(w);
    if (!holder) return;
    let t = holder.firstChild;
    if (!t || t.nodeType !== Node.TEXT_NODE || holder.childNodes.length !== 1) {
      t = document.createTextNode(holder.textContent);
    }
    w.parentNode.replaceChild(t, w);
  }

  function restoreAll(root) {
    const scope = root || document;
    const wrappers = scope.querySelectorAll ? scope.querySelectorAll('h2p-s') : [];
    for (const w of wrappers) unwrap(w);
  }

  function hasUnknownChar(text) {
    for (const ch of text.matchAll(CJK_ANY)) {
      if (!cache.has(ch[0]) && !missing.has(ch[0])) return true;
    }
    return false;
  }

  function mutateQuietly(fn) {
    if (observer) observer.disconnect();
    try { fn(); } finally { observeNow(); }
  }

  function observeNow() {
    if (!observer || stopped || !document.documentElement) return;
    observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  }

  // Process queued roots in ~8 ms slices.
  async function processQueue(gen) {
    if (working || retryTimer) return;
    working = true;
    try {
      while (pending.size && !stopped && gen === generation && mode !== 1 && !retryTimer) {
        const roots = Array.from(pending).filter((r) => r.isConnected);
        pending = new Set();
        let nodes = [];
        for (const r of roots) nodes = nodes.concat(collectTextNodes(r));
        if (!nodes.length) continue;
        const chars = new Set();
        for (const n of nodes) for (const ch of n.nodeValue.matchAll(CJK_ANY)) chars.add(ch[0]);
        const ok = await ensureMappings(chars);
        if (gen !== generation || stopped) continue;
        if (!ok) {
          // Worker restarting / port closed / fetch failure: retry with backoff.
          if (retryCount < RETRY_DELAYS.length) {
            for (const r of roots) if (r.isConnected) pending.add(r);
            retryTimer = setTimeout(() => {
              retryTimer = null;
              processQueue(generation);
            }, RETRY_DELAYS[retryCount++]);
          } else {
            retryCount = 0; // give up on this batch
          }
          continue;
        }
        retryCount = 0;
        let i = 0;
        while (i < nodes.length && !stopped && gen === generation) {
          await new Promise((resolve) => idle(resolve));
          if (gen !== generation) break;
          const t0 = performance.now();
          mutateQuietly(() => {
            while (i < nodes.length && performance.now() - t0 < 8) {
              const n = nodes[i++];
              if (!n.isConnected || !CJK_TEST.test(n.nodeValue)) {
                // Kept text that lost all CJK: hand the node back to the page.
                if (n.isConnected && n.parentNode && n.parentNode.nodeName === ORIG_TAG) {
                  unwrap(n.parentNode.parentNode);
                }
                continue;
              }
              const holder = n.parentNode;
              const inWrapper = holder && holder.nodeName === ORIG_TAG &&
                holder.parentNode && holder.parentNode.nodeName === TAG;
              if (!inWrapper && isSkippedElement(n.parentElement)) continue;
              if (hasUnknownChar(n.nodeValue)) {
                // Text changed after the lookup: needs another mapping pass.
                pending.add(inWrapper ? holder.parentNode : n);
                continue;
              }
              if (inWrapper) renderWrapper(holder.parentNode);
              else annotateNode(n);
            }
          });
        }
      }
    } finally {
      working = false;
    }
    if (pending.size && !stopped && mode !== 1 && !retryTimer) processQueue(generation);
  }

  function schedule(root) {
    pending.add(root);
    processQueue(generation);
  }

  function onMutations(mutations) {
    if (stopped || mode === 1) return;
    let any = false;
    for (const m of mutations) {
      if (m.type === 'characterData') {
        const t = m.target;
        if (!t.isConnected) continue;
        const p = t.parentElement;
        if (p && p.tagName.toUpperCase() === ORIG_TAG && p.parentElement &&
            p.parentElement.tagName.toUpperCase() === TAG) {
          pending.add(p.parentElement); // page updated our kept Text node
          any = true;
          continue;
        }
        if (p && p.closest && p.closest('h2p-s')) continue;
        pending.add(t);
        any = true;
      } else {
        for (const n of m.addedNodes) {
          if (!n.isConnected) continue;
          if (n.nodeType === Node.ELEMENT_NODE) {
            if (n.tagName.toUpperCase() === TAG) continue;
            if (n.closest && n.closest('h2p-s')) continue;
          } else if (n.nodeType !== Node.TEXT_NODE) {
            continue;
          } else if (n.parentElement && n.parentElement.closest('h2p-s')) {
            continue;
          }
          pending.add(n);
          any = true;
        }
      }
    }
    if (!any || throttleTimer) return;
    // Throttle, not debounce: continuously mutating pages must still progress.
    throttleTimer = setTimeout(() => {
      throttleTimer = null;
      processQueue(generation);
    }, 250);
  }

  function applyMode(newMode) {
    if (stopped) return;
    if (newMode !== 0 && newMode !== 1 && newMode !== 2) newMode = DEFAULT_MODE;
    if (newMode === mode && observer) return;
    mode = newMode;
    generation++;
    pending = new Set();
    clearTimeout(throttleTimer);
    clearTimeout(retryTimer);
    throttleTimer = retryTimer = null;
    retryCount = 0;
    mutateQuietly(() => restoreAll(document));
    if (mode !== 1) {
      if (document.body) schedule(document.body);
    }
  }

  function init() {
    observer = new MutationObserver(onMutations);
    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'sync' && changes[MODE_KEY]) {
          const v = changes[MODE_KEY].newValue;
          applyMode(v === undefined ? DEFAULT_MODE : v);
        }
      });
      chrome.storage.sync.get(MODE_KEY, (data) => {
        if (chrome.runtime.lastError) { stop(); return; }
        const v = data && data[MODE_KEY];
        mode = (v === 0 || v === 1 || v === 2) ? v : DEFAULT_MODE;
        observeNow();
        if (mode !== 1 && document.body) schedule(document.body);
      });
    } catch (e) {
      stop();
    }
  }

  init();
})();
