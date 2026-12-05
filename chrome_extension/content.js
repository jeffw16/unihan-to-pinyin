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
  // Roots whose mapping lookup failed. They are retried with growing backoff
  // and are never dropped; any successful lookup flushes them back to pending.
  let deferred = new Set();
  let deferredTimer = null;
  let deferredAttempt = 0;
  const RETRY_DELAYS = [500, 2000, 10000, 30000]; // last one repeats
  let working = false;
  let designOn = false;
  // wrapper -> the page's Text node it holds (to notice a replaced node)
  const kept = new WeakMap();

  function stop() {
    stopped = true;
    if (observer) observer.disconnect();
    clearTimeout(throttleTimer);
    clearTimeout(deferredTimer);
    throttleTimer = deferredTimer = null;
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
    if (!need.length) return 'cached';
    const resp = await safeSend({ type: 'lookup', chars: need });
    if (!resp || !resp.ok) return 'fail';
    for (const c of need) {
      if (Object.prototype.hasOwnProperty.call(resp.result, c)) cache.set(c, resp.result[c]);
      else missing.add(c);
    }
    return 'ok';
  }

  const LATIN_DIGIT = /[A-Za-z0-9]/;

  function el(tag, attrs) {
    const e = document.createElement(tag);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    return e;
  }

  // The visible part contains no text nodes: characters and pinyin come from
  // CSS pseudo-content (content: attr(...)), so an annotated element's
  // textContent is exactly the page's original text.
  //   mode 2: <ruby><h2p-b data-c="你"></h2p-b><rt data-p="nǐ"></rt>...</ruby>
  //           plain runs: <h2p-b data-c="abc"></h2p-b>
  //   mode 0: <h2p-b data-c="nǐ "></h2p-b> per character
  function buildFragment(text) {
    const frag = document.createDocumentFragment();
    const chars = Array.from(text);
    let plain = '';
    let ruby = null;
    const flushPlain = () => {
      if (plain) { frag.appendChild(el('h2p-b', { 'data-c': plain })); plain = ''; }
    };
    const flushRuby = () => { if (ruby) { frag.appendChild(ruby); ruby = null; } };
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      const full = cache.get(ch);
      if (full === undefined) {
        flushRuby();
        plain += ch;
        continue;
      }
      const readings = full.split(/\s+/);
      flushPlain();
      if (mode === 0) {
        // A space between consecutive syllables, and after a run only when a
        // Latin letter or digit follows.
        const next = chars[i + 1];
        const sep = next !== undefined && (cache.has(next) || LATIN_DIGIT.test(next));
        const b = el('h2p-b', { 'data-c': readings[0] + (sep ? ' ' : '') });
        if (readings.length > 1) b.title = full;
        frag.appendChild(b);
      } else {
        if (!ruby) ruby = document.createElement('ruby');
        const base = el('h2p-b', { 'data-c': ch });
        if (readings.length > 1) base.title = full;
        ruby.appendChild(base);
        ruby.appendChild(el('rt', { 'data-p': readings[0] }));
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
    kept.set(wrapper, node);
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
    observer.observe(document.documentElement, {
      childList: true, subtree: true, characterData: true,
      attributes: true, attributeFilter: ['contenteditable'],
    });
  }

  // Process queued roots in ~8 ms slices.
  async function processQueue(gen) {
    if (working) return;
    working = true;
    try {
      while (pending.size && !stopped && gen === generation && mode !== 1) {
        const roots = Array.from(pending).filter((r) => r.isConnected);
        pending = new Set();
        let nodes = [];
        for (const r of roots) nodes = nodes.concat(collectTextNodes(r));
        if (!nodes.length) continue;
        const chars = new Set();
        for (const n of nodes) for (const ch of n.nodeValue.matchAll(CJK_ANY)) chars.add(ch[0]);
        const res = await ensureMappings(chars);
        if (gen !== generation || stopped) continue;
        if (res === 'fail') {
          // Worker restarting / port closed / fetch failure: park the roots.
          for (const r of roots) if (r.isConnected) deferred.add(r);
          scheduleDeferred();
          continue;
        }
        if (res === 'ok') flushDeferred();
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
    if (pending.size && !stopped && mode !== 1) processQueue(generation);
  }

  function scheduleDeferred() {
    if (deferredTimer || stopped) return;
    const delay = RETRY_DELAYS[Math.min(deferredAttempt++, RETRY_DELAYS.length - 1)];
    deferredTimer = setTimeout(() => {
      deferredTimer = null;
      for (const r of deferred) pending.add(r);
      deferred = new Set();
      processQueue(generation);
    }, delay);
  }

  // A lookup succeeded, so the worker is back: retry parked roots right away.
  function flushDeferred() {
    deferredAttempt = 0;
    clearTimeout(deferredTimer);
    deferredTimer = null;
    for (const r of deferred) pending.add(r);
    deferred = new Set();
  }

  function schedule(root) {
    pending.add(root);
    processQueue(generation);
  }

  // The page changed the children of a holder (replaceWith/before/after/
  // splitText/remove on our kept Text node, or moved the node away). Unless it
  // still holds exactly the one Text node we kept, give its children back to
  // the page in place of the wrapper. Runs inside mutateQuietly.
  function repairHolder(holder, requeue) {
    const w = holder.parentNode;
    if (!w || w.nodeName !== TAG) return;
    const t = holder.firstChild;
    const kn = kept.get(w);
    if (holder.childNodes.length === 1 && t.nodeType === Node.TEXT_NODE &&
        (kn === undefined || kn === t)) {
      requeue(w); // same node, maybe changed: re-render from it
      return;
    }
    const parent = w.parentNode;
    if (!parent) return;
    const moved = Array.from(holder.childNodes);
    for (const c of moved) parent.insertBefore(c, w);
    parent.removeChild(w);
    for (const c of moved) requeue(c);
  }

  function onMutations(mutations) {
    if (stopped || mode === 1) return;
    let any = false;
    let holders = null;
    let editables = null;
    for (const m of mutations) {
      if (m.type === 'attributes') {
        (editables || (editables = new Set())).add(m.target);
      } else if (m.type === 'characterData') {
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
      } else if (m.target.nodeName === ORIG_TAG) {
        (holders || (holders = new Set())).add(m.target);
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
    if (holders || editables) {
      mutateQuietly(() => {
        const requeue = (r) => { pending.add(r); any = true; };
        if (holders) for (const h of holders) repairHolder(h, requeue);
        if (editables) {
          for (const e of editables) {
            if (!e.isConnected) continue;
            if (isEditableAttr(e)) restoreAll(e);
            else requeue(e); // no longer editable: annotate it
          }
        }
      });
    }
    if (!any || throttleTimer) return;
    // Throttle, not debounce: continuously mutating pages must still progress.
    throttleTimer = setTimeout(() => {
      throttleTimer = null;
      processQueue(generation);
    }, 250);
  }

  // designMode makes the whole document editable: stop and restore.
  function checkDesignMode() {
    if (stopped) return;
    const on = document.designMode === 'on';
    if (on === designOn) return;
    designOn = on;
    generation++;
    pending = new Set();
    deferred = new Set();
    clearTimeout(throttleTimer);
    clearTimeout(deferredTimer);
    throttleTimer = deferredTimer = null;
    deferredAttempt = 0;
    if (on) mutateQuietly(() => restoreAll(document));
    else if (mode !== 1 && document.body) schedule(document.body);
  }

  // Copy: pseudo-content cannot be selected, so rebuild the clipboard text
  // when the selection touches annotated text. Otherwise stay out of the way.
  const BLOCK_TAGS = new Set([
    'P', 'DIV', 'LI', 'UL', 'OL', 'TR', 'TABLE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
    'BLOCKQUOTE', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'NAV', 'ASIDE', 'PRE',
    'DL', 'DT', 'DD', 'FIGURE', 'FIGCAPTION', 'HR', 'MAIN', 'FORM', 'FIELDSET',
  ]);
  const OMIT_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'H2P-O']);

  function onCopy(e) {
    try {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount || !e.clipboardData) return;
      const ae = document.activeElement;
      if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA')) return;
      if (!document.querySelector('h2p-s')) return;
      const r = sel.getRangeAt(0);
      const live = Array.from(document.querySelectorAll('h2p-s')).filter((w) => r.intersectsNode(w));
      if (!live.length) return;
      const mc = r.commonAncestorContainer;
      const inside = live.find((w) => w.contains(mc));
      if (inside) {
        // The whole selection lies inside one wrapper.
        let t;
        if (mode === 2) {
          t = Array.from(inside.querySelectorAll('h2p-b'))
            .filter((b) => r.intersectsNode(b)).map((b) => b.getAttribute('data-c')).join('');
        } else {
          const o = originalNodeOf(inside);
          t = o ? o.textContent : '';
        }
        e.clipboardData.setData('text/plain', t);
        e.preventDefault();
        return;
      }
      const frag = r.cloneContents();
      const clones = Array.from(frag.querySelectorAll('h2p-s'));
      const m = r.commonAncestorContainer;
      const inPre = !!((m.nodeType === 1 ? m : m.parentElement) || document.body).closest('pre');
      let out = '';
      const nl = () => { if (out && !out.endsWith('\n')) out += '\n'; };
      const add = (str) => {
        if (!inPre) str = str.replace(/\s+/g, ' ');
        if (!out || out.endsWith('\n')) str = str.replace(/^ /, '');
        out += str;
      };
      const wrapperText = (c) => {
        if (mode === 2) {
          // The selected part only: the characters (not pinyin).
          return Array.from(c.querySelectorAll('h2p-b'), (b) => b.getAttribute('data-c')).join('');
        }
        const k = clones.indexOf(c);
        const lw = clones.length === live.length ? live[k] : null;
        const o = lw && originalNodeOf(lw);
        if (o) return o.textContent;
        const co = c.querySelector('h2p-o');
        return co ? co.textContent : '';
      };
      const walk = (node) => {
        for (let n = node.firstChild; n; n = n.nextSibling) {
          if (n.nodeType === Node.TEXT_NODE) { add(n.nodeValue); continue; }
          if (n.nodeType !== Node.ELEMENT_NODE) continue;
          const tag = n.tagName.toUpperCase();
          if (tag === TAG) { out += wrapperText(n); continue; }
          if (OMIT_TAGS.has(tag)) continue;
          if (tag === 'BR') { out += '\n'; continue; }
          const block = BLOCK_TAGS.has(tag);
          if (block) nl();
          walk(n);
          if (block) nl();
        }
      };
      walk(frag);
      e.clipboardData.setData('text/plain', out.replace(/\n$/, ''));
      e.preventDefault();
    } catch (err) {
      // Fall back to the browser's own copy.
    }
  }

  function applyMode(newMode) {
    if (stopped) return;
    if (newMode !== 0 && newMode !== 1 && newMode !== 2) newMode = DEFAULT_MODE;
    if (newMode === mode && observer) return;
    mode = newMode;
    generation++;
    pending = new Set();
    clearTimeout(throttleTimer);
    clearTimeout(deferredTimer);
    throttleTimer = deferredTimer = null;
    deferred = new Set();
    deferredAttempt = 0;
    mutateQuietly(() => restoreAll(document));
    if (mode !== 1 && !designOn) {
      if (document.body) schedule(document.body);
    }
  }

  function init() {
    observer = new MutationObserver(onMutations);
    document.addEventListener('copy', onCopy, true);
    document.addEventListener('focusin', checkDesignMode, true);
    document.addEventListener('input', checkDesignMode, true);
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
        designOn = document.designMode === 'on';
        if (mode !== 1 && !designOn && document.body) schedule(document.body);
      });
    } catch (e) {
      stop();
    }
  }

  init();
})();
