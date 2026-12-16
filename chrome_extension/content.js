(() => {
  'use strict';
  if (window.__h2pLoaded) return;
  window.__h2pLoaded = true;

  // This script runs in Chrome's isolated world: the Node.prototype patches in
  // main-world.js do not apply here, so every DOM access below is native.
  // Our own elements are compared by localName (always lowercase, also in
  // XHTML documents, where tagName/nodeName keep the source case).
  const TAG = 'h2p-s';
  const ORIG_TAG = 'h2p-o'; // hidden holder of the page's own Text node
  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION',
    'TITLE', 'CODE', 'PRE', 'SVG', 'MATH', 'RUBY', 'RT', 'RP', 'H2P-S', 'H2P-O',
  ]);
  // CJK Unified Ideographs, Extensions A-I, and Compatibility Ideographs.
  const CJK_CHAR = /[㐀-䶿一-鿿豈-﫿\u{20000}-\u{323AF}]/u;
  const CJK_TEST = new RegExp(CJK_CHAR.source, 'u');
  const CJK_ANY = new RegExp(CJK_CHAR.source, 'gu');
  // Variation selectors and combining marks stay with the character before them.
  const EXTENDER = /[︀-️\u{E0100}-\u{E01EF}\p{M}]/u;
  const VARIATION = /[︀-️\u{E0100}-\u{E01EF}]/gu;

  const DEFAULT_MODE = 2;
  const MODE_KEY = 'mode';
  const SLICE_MS = 8;

  let mode = DEFAULT_MODE;
  let stopped = false;
  let started = false; // the first full pass has begun (after load + idle)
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

  const isTag = (n, name) => !!n && n.nodeType === Node.ELEMENT_NODE && n.localName === name;

  // Without a live extension context nothing can be (re-)annotated, and a
  // wrapper left behind would hide later page updates to its kept Text node.
  // restoreAll is DOM-only, so it works without the context.
  function stop() {
    stopped = true;
    if (observer) observer.disconnect();
    clearTimeout(throttleTimer);
    clearTimeout(deferredTimer);
    throttleTimer = deferredTimer = null;
    try { restoreAll(document); } catch (e) { /* nothing more to do */ }
  }

  // A reloaded or removed extension leaves this script orphaned: chrome.runtime
  // loses its id. Checking that is cheap, so hooks that run anyway call it.
  function contextDead() {
    if (stopped) return true;
    let alive = false;
    try { alive = !!(chrome.runtime && chrome.runtime.id); } catch (e) { alive = false; }
    if (alive) return false;
    stop();
    return true;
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
  const nextIdle = () => new Promise((resolve) => idle(resolve));

  function isEditableAttr(el) {
    const ce = el.getAttribute('contenteditable');
    if (ce === null) return false;
    const v = ce.toLowerCase();
    return v !== 'false' && v !== 'inherit';
  }

  // Attribute checks only: reading isContentEditable forces style recalcs.
  // designMode is read live every time (it can change without any event we see).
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
    return isTag(o, ORIG_TAG) ? o : null;
  }

  // Start collecting the Text nodes under `root` into `out`. Returns null when
  // done already, otherwise a resumable walk: step() returns true when the
  // walk is finished, false when it stopped at its time budget.
  function beginCollect(root, out) {
    if (isTag(root, TAG)) {
      // A wrapper queued for re-rendering: its kept Text node is the work item.
      const o = originalNodeOf(root);
      if (o && o.firstChild && o.firstChild.nodeType === Node.TEXT_NODE) out.push(o.firstChild);
      return null;
    }
    const start = root.nodeType === Node.TEXT_NODE ? root.parentElement : root;
    if (!start || isSkippedElement(start.nodeType === 1 ? start : start.parentElement)) {
      return null;
    }
    if (root.nodeType === Node.TEXT_NODE) {
      if (CJK_TEST.test(root.nodeValue)) out.push(root);
      return null;
    }
    let limit = 0; // performance.now() deadline of the current step
    let calls = 0;
    let over = false;
    // The filter also checks the clock for nodes it would not return, so a
    // long run of non-matching nodes cannot overrun the slice. Returning
    // ACCEPT for a text node it would REJECT, or an element it would SKIP,
    // only makes nextNode() return it (descent is unchanged); step() ignores it.
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
      acceptNode(n) {
        let res;
        if (n.nodeType === Node.ELEMENT_NODE) {
          if (SKIP_TAGS.has(n.tagName.toUpperCase()) || isEditableAttr(n)) return NodeFilter.FILTER_REJECT;
          res = NodeFilter.FILTER_SKIP;
        } else {
          res = CJK_TEST.test(n.nodeValue) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
        }
        if (res !== NodeFilter.FILTER_ACCEPT && (++calls & 127) === 0 &&
            performance.now() > limit) {
          over = true;
          return NodeFilter.FILTER_ACCEPT;
        }
        return res;
      },
    });
    return {
      step(deadline) {
        // The page may detach or move the node the walker rests on between
        // slices; nextNode() would then end early or walk outside the root.
        // Start over from the root: already wrapped text is rejected (h2p-s).
        if (!root.isConnected) return true;
        if (!root.contains(walker.currentNode)) { pending.add(root); return true; }
        limit = deadline;
        over = false;
        let k = 0;
        let n;
        while ((n = walker.nextNode())) {
          if (over) return false; // sentinel, not a real match
          if (!root.contains(n)) { pending.add(root); return true; }
          out.push(n);
          if ((++k & 63) === 0 && performance.now() > limit) return false;
        }
        return true;
      },
    };
  }

  // Collect from all roots into one shared array, one time slice per idle
  // callback; the budget of a slice is shared by all roots, and a new idle
  // callback is awaited only when it runs out. Returns false if cancelled.
  async function collectAll(roots, nodes, gen) {
    let deadline = 0; // already expired: the first step waits for an idle callback
    for (const r of roots) {
      const walk = beginCollect(r, nodes);
      if (!walk) continue;
      for (;;) {
        if (performance.now() >= deadline) {
          await nextIdle();
          if (gen !== generation || stopped) return false;
          deadline = performance.now() + SLICE_MS;
        }
        if (walk.step(deadline)) break;
      }
    }
    return true;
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
  // A character is one unit with the variation selectors and combining marks
  // that follow it (葛 + U+E0100 stays together in data-c).
  function buildFragment(text) {
    const frag = document.createDocumentFragment();
    const units = []; // [base, whole unit]
    for (const ch of text) {
      if (units.length && EXTENDER.test(ch)) units[units.length - 1][1] += ch;
      else units.push([ch, ch]);
    }
    let plain = '';
    let ruby = null;
    const flushPlain = () => {
      if (plain) { frag.appendChild(el('h2p-b', { 'data-c': plain })); plain = ''; }
    };
    const flushRuby = () => { if (ruby) { frag.appendChild(ruby); ruby = null; } };
    for (let i = 0; i < units.length; i++) {
      const [ch, unit] = units[i];
      const full = cache.get(ch);
      if (full === undefined) {
        flushRuby();
        plain += unit;
        continue;
      }
      const readings = full.split(/\s+/);
      flushPlain();
      if (mode === 0) {
        // A space between consecutive syllables, and after a run only when a
        // Latin letter or digit follows. Variation selectors ride along
        // (invisible); the original text, marks included, is kept in h2p-o.
        const next = units[i + 1] && units[i + 1][0];
        const sep = next !== undefined && (cache.has(next) || LATIN_DIGIT.test(next));
        const vs = (unit.slice(ch.length).match(VARIATION) || []).join('');
        const b = el('h2p-b', { 'data-c': readings[0] + vs + (sep ? ' ' : '') });
        if (readings.length > 1) b.title = full;
        frag.appendChild(b);
      } else {
        if (!ruby) ruby = document.createElement('ruby');
        const base = el('h2p-b', { 'data-c': unit });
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
    if (!observer || stopped || !started || !document.documentElement) return;
    observer.observe(document.documentElement, {
      childList: true, subtree: true, characterData: true,
      attributes: true, attributeFilter: ['contenteditable'],
    });
  }

  // Process queued roots in ~8 ms slices (collection, lookup and rendering).
  async function processQueue(gen) {
    if (working || contextDead()) return;
    working = true;
    try {
      while (pending.size && !stopped && gen === generation && mode !== 1) {
        if (contextDead()) break;
        checkDesignMode(); // trust the live document.designMode, not a flag
        if (gen !== generation) break;
        if (designOn) { pending = new Set(); break; }
        const roots = Array.from(pending).filter((r) => r.isConnected);
        pending = new Set();
        const nodes = [];
        if (!(await collectAll(roots, nodes, gen))) continue;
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
          await nextIdle();
          if (gen !== generation) break;
          const t0 = performance.now();
          mutateQuietly(() => {
            while (i < nodes.length && performance.now() - t0 < SLICE_MS) {
              const n = nodes[i++];
              const holder = n.parentNode;
              const inWrapper = isTag(holder, ORIG_TAG) && isTag(holder.parentNode, TAG);
              if (!n.isConnected || !CJK_TEST.test(n.nodeValue)) {
                // Kept text that lost all CJK: hand the node back to the page.
                if (n.isConnected && inWrapper) unwrap(holder.parentNode);
                continue;
              }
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
  // the page in place of the wrapper. Runs inside mutateQuietly. main-world.js
  // may already have moved extra children out and/or detached the wrapper
  // (removeChild/insertBefore/replaceChild on the kept node); that state is
  // handled: a detached wrapper is ignored, a holder with just its node is
  // simply re-rendered.
  function repairHolder(holder, requeue) {
    const w = holder.parentNode;
    if (!isTag(w, TAG) || !w.parentNode) return;
    const t = holder.firstChild;
    const kn = kept.get(w);
    if (t && holder.childNodes.length === 1 && t.nodeType === Node.TEXT_NODE &&
        (kn === undefined || kn === t)) {
      requeue(w); // same node, maybe changed: re-render from it
      return;
    }
    const parent = w.parentNode;
    const moved = Array.from(holder.childNodes);
    for (const c of moved) parent.insertBefore(c, w);
    parent.removeChild(w);
    for (const c of moved) requeue(c);
  }

  // Wrappers that arrive in a place we never annotate (editable region,
  // designMode, <pre>, <code>, ...), e.g. editor.innerHTML += post.innerHTML:
  // give their Text nodes back. Runs inside mutateQuietly.
  function stripAdded(n) {
    if (isTag(n, TAG)) {
      if (isSkippedElement(n.parentElement)) unwrap(n);
    } else if (n.nodeType === Node.ELEMENT_NODE) {
      for (const w of n.querySelectorAll('h2p-s')) {
        if (w.parentNode && isSkippedElement(w.parentElement)) unwrap(w);
      }
    }
  }

  function onMutations(mutations) {
    if (contextDead() || mode === 1) return;
    let any = false;
    let holders = null;
    let editables = null;
    let strip = null;
    for (const m of mutations) {
      if (m.type === 'attributes') {
        (editables || (editables = new Set())).add(m.target);
      } else if (m.type === 'characterData') {
        const t = m.target;
        if (!t.isConnected) continue;
        const p = t.parentElement;
        if (isTag(p, ORIG_TAG) && isTag(p.parentElement, TAG)) {
          pending.add(p.parentElement); // page updated our kept Text node
          any = true;
          continue;
        }
        if (p && p.closest && p.closest('h2p-s')) continue;
        pending.add(t);
        any = true;
      } else if (isTag(m.target, ORIG_TAG)) {
        (holders || (holders = new Set())).add(m.target);
      } else {
        if (!m.addedNodes.length) continue; // removals need no skip check
        const tgt = m.target;
        const skippedHere = tgt.nodeType === Node.ELEMENT_NODE && isSkippedElement(tgt) &&
          !tgt.closest('h2p-s');
        for (const n of m.addedNodes) {
          if (!n.isConnected) continue;
          if (skippedHere) {
            (strip || (strip = [])).push(n);
            continue;
          }
          if (n.nodeType === Node.ELEMENT_NODE) {
            if (isTag(n, TAG)) {
              // A wrapper arriving alone (cloned, moved): stripAdded keeps it
              // unless it landed in a skipped place.
              if (!(n.parentElement && n.parentElement.closest('h2p-s'))) {
                (strip || (strip = [])).push(n);
              }
              continue;
            }
            if (n.closest && n.closest('h2p-s')) continue;
            // An element carrying wrappers (into <pre>, <code>, <ruby>, or its
            // own skipped descendants) or itself editable: stripAdded checks
            // each wrapper against the skip list.
            if (n.querySelector('h2p-s') || isEditableAttr(n)) (strip || (strip = [])).push(n);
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
    if (holders || editables || strip) {
      mutateQuietly(() => {
        const requeue = (r) => { pending.add(r); any = true; };
        if (holders) for (const h of holders) repairHolder(h, requeue);
        if (strip) for (const n of strip) if (n.isConnected) stripAdded(n);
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

  // designMode makes the whole document editable: stop and restore. It can be
  // switched without any event of ours, so this is also called from several
  // early signals (focus, selection, mouse, key, input), at the top of every
  // processQueue batch, and in applyMode.
  function checkDesignMode() {
    if (contextDead() || !started) return;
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
  // main-world.js carries the same function for Selection.prototype.toString,
  // so a page that builds its own clipboard text gets the same result.
  // BEGIN SHARED: selection text. Keep byte-identical in content.js and main-world.js.
  // Rebuilds the plain text of a Range over the live DOM, with the original
  // characters of annotated (h2p-s) text. Only uses unpatched DOM members.
  const { touchesWrapper, selectionText } = (() => {
    const BLOCK = new Set([
      'p', 'div', 'li', 'ul', 'ol', 'tr', 'table', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
      'blockquote', 'section', 'article', 'header', 'footer', 'nav', 'aside', 'pre',
      'dl', 'dt', 'dd', 'figure', 'figcaption', 'hr', 'main', 'form', 'fieldset',
      'caption', 'details', 'summary', 'address',
    ]);
    const OMIT = new Set(['script', 'style', 'noscript', 'template', 'head', 'title', 'h2p-o']);
    const COLLAPSE = /[ \t\n\r\f]+/g;

    function touchesWrapper(r) {
      let root = r.commonAncestorContainer;
      if (root.nodeType === 9) root = root.documentElement;
      else if (root.nodeType !== 1) root = root.parentElement;
      if (!root) return false;
      if (root.closest('h2p-s')) return true;
      for (const w of root.querySelectorAll('h2p-s')) {
        if (r.intersectsNode(w)) return true;
      }
      return false;
    }

    function selectionText(r) {
      const parts = [];
      let lineStart = true; // nothing yet, or just after a newline or tab
      let lastNl = true;
      let lastSp = false; // last char is a collapsible space
      const wsCache = new Map();
      const wsOf = (el) => {
        if (!el) return 'normal';
        let v = wsCache.get(el);
        if (v === undefined) { v = getComputedStyle(el).whiteSpace; wsCache.set(el, v); }
        return v;
      };
      const emit = (s, collapsible) => {
        if (!s) return;
        parts.push(s);
        const c = s.charAt(s.length - 1);
        lastNl = c === '\n';
        lineStart = lastNl || c === '\t';
        lastSp = collapsible && c === ' ';
      };
      const trimSp = () => {
        if (!lastSp) return;
        const p = parts.length - 1;
        parts[p] = parts[p].slice(0, -1);
        lastSp = lineStart = lastNl = false;
      };
      const nl = () => { trimSp(); if (!lastNl) emit('\n', false); };
      // One normalization for all text, wrapper text included. Only HTML
      // whitespace collapses (not U+3000), and only where white-space allows.
      const add = (str, ws) => {
        if (!str) return;
        if (ws === 'pre' || ws === 'pre-wrap' || ws === 'break-spaces') { emit(str, false); return; }
        if (ws === 'pre-line') {
          str = str.replace(/[ \t\r\f]*\n[ \t\r\f]*/g, '\n').replace(/[ \t\r\f]+/g, ' ');
        } else {
          str = str.replace(COLLAPSE, ' ');
        }
        if (lineStart || lastSp) str = str.replace(/^ /, '');
        emit(str, true);
      };
      const sc = r.startContainer, so = r.startOffset, ec = r.endContainer, eo = r.endOffset;
      const textOf = (t) => {
        const s = t.nodeValue;
        return s.slice(t === sc ? so : 0, t === ec ? eo : s.length);
      };
      // The selected part of a wrapper: the characters of the selected bases
      // (not the pinyin); without any <rt> (Pinyin only mode, or no mapped
      // character) the whole original text.
      const wrapperText = (w, ctx) => {
        let t = '';
        if (w.querySelector('rt')) {
          for (const b of w.querySelectorAll('h2p-b')) {
            if (r.intersectsNode(b)) t += b.getAttribute('data-c');
          }
        } else {
          const o = w.firstElementChild;
          if (o && o.localName === 'h2p-o') t = o.textContent;
        }
        add(t, wsOf(ctx));
      };
      const hasBox = (el) => el.getClientRects().length > 0 || getComputedStyle(el).display === 'contents';
      const isCell = (el) => !!el && (el.localName === 'td' || el.localName === 'th');
      const walk = (node, ctx) => {
        const kids = node.childNodes;
        for (let i = 0; i < kids.length; i++) {
          const c = kids[i];
          if (!r.intersectsNode(c)) continue;
          if (c.nodeType === 3) { add(textOf(c), wsOf(ctx)); continue; }
          if (c.nodeType !== 1) continue;
          const ln = c.localName;
          if (ln === 'h2p-s') { wrapperText(c, ctx); continue; }
          if (OMIT.has(ln)) continue;
          if (ln === 'br') { trimSp(); emit('\n', false); continue; }
          if (!hasBox(c)) continue; // e.g. display:none anti-scrape text
          const block = BLOCK.has(ln);
          if (block) nl();
          walk(c, c);
          if (block) nl();
          if (isCell(c)) {
            const nx = c.nextElementSibling;
            if (isCell(nx) && r.intersectsNode(nx)) { trimSp(); emit('\t', false); }
          }
        }
      };
      let root = r.commonAncestorContainer;
      if (root.nodeType === 9) root = root.documentElement;
      if (root.nodeType !== 1) {
        add(textOf(root), wsOf(root.parentElement));
      } else {
        const w = root.closest('h2p-s');
        if (w) wrapperText(w, w.parentElement);
        else walk(root, root);
      }
      trimSp();
      const out = parts.join('');
      return out.endsWith('\n') ? out.slice(0, -1) : out;
    }

    return { touchesWrapper, selectionText };
  })();
  // END SHARED

  function onCopy(e) {
    try {
      if (e.defaultPrevented) return; // the page already handled this copy
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount || !e.clipboardData) return;
      const ae = document.activeElement;
      if (ae && (ae.localName === 'input' || ae.localName === 'textarea')) return;
      if (!document.querySelector('h2p-s')) return;
      const r = sel.getRangeAt(0);
      if (!touchesWrapper(r)) return;
      e.clipboardData.setData('text/plain', selectionText(r));
      e.preventDefault();
    } catch (err) {
      // Fall back to the browser's own copy.
    }
  }

  function applyMode(newMode) {
    if (stopped) return;
    if (newMode !== 0 && newMode !== 1 && newMode !== 2) newMode = DEFAULT_MODE;
    if (!started) { mode = newMode; return; } // the first pass will use it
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
    designOn = document.designMode === 'on';
    if (mode !== 1 && !designOn && document.body) schedule(document.body);
  }

  // The first full pass waits for window 'load' (so SSR hydration with
  // React/Vue is not disturbed by wrappers appearing under it), or, when load
  // is held up (hung iframe, long stream), START_FALLBACK_MS after
  // DOMContentLoaded, then for an idle callback.
  const START_FALLBACK_MS = 3000;
  function startAfterLoad() {
    let queued = false;
    let timer = null;
    const begin = () => {
      if (queued) return;
      queued = true;
      clearTimeout(timer);
      window.removeEventListener('load', begin);
      document.removeEventListener('DOMContentLoaded', arm);
      idle(() => {
        if (stopped || started) return;
        started = true;
        designOn = document.designMode === 'on';
        observeNow();
        if (mode !== 1 && !designOn && document.body) schedule(document.body);
      });
    };
    const arm = () => {
      if (!queued && !timer) timer = setTimeout(begin, START_FALLBACK_MS);
    };
    if (document.readyState === 'complete') { begin(); return; }
    window.addEventListener('load', begin, { once: true });
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', arm, { once: true });
    else arm();
  }

  function init() {
    observer = new MutationObserver(onMutations);
    // Bubble phase on window: runs after the page's own copy handlers (and
    // document.oncopy), so pages that block copying or add a credit line win.
    window.addEventListener('copy', onCopy);
    for (const type of ['focusin', 'input', 'selectionchange', 'mousedown', 'keydown']) {
      document.addEventListener(type, checkDesignMode, true);
    }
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
        startAfterLoad();
      });
    } catch (e) {
      stop();
    }
  }

  init();
})();
