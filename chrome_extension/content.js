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
  let sweeper = null; // DOM-only observer that unwraps arriving wrappers after stop()
  let rootWatcher = null; // notices that document.open() replaced documentElement
  // Nodes the page removed (a move is a removal plus an insertion) while a
  // pass was running; a resumable walk checks its resting place against it.
  // Only filled while `working`, so idle pages pay nothing.
  const removedNodes = new WeakSet();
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
    if (rootWatcher) rootWatcher.disconnect();
    clearTimeout(throttleTimer);
    clearTimeout(deferredTimer);
    throttleTimer = deferredTimer = null;
    try { restoreAll(document); } catch (e) { /* nothing more to do */ }
    // Wrappers can still arrive afterwards (Turbo/PJAX restoring a cloned
    // snapshot of the body); unwrapping them needs no extension context.
    try {
      if (!sweeper) {
        sweeper = new MutationObserver((records) => {
          for (const m of records) for (const n of m.addedNodes) if (n.isConnected) unwrapIn(n);
        });
        // The document itself, not documentElement: document.open() replaces
        // the latter, and an observer registration on the former survives.
        sweeper.observe(document, { childList: true, subtree: true });
      }
    } catch (e) { /* nothing more to do */ }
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
    // Where the walk rests between slices: [node, its parent] from the node the
    // walker stands on up to `root`. Rebuilt at the end of every slice.
    let chain = null;
    let done = null; // Set of the nodes pushed to `out`, once a re-descent can repeat some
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
    const record = () => {
      chain = [];
      for (let n = walker.currentNode; n; n = n.parentNode) {
        removedNodes.delete(n); // earlier removals are history; it is in place now
        chain[chain.length] = [n, n.parentNode];
        if (n === root) break;
      }
    };
    // The page may move or detach the node the walker rests on, or one of its
    // ancestors, between slices; nextNode() would then continue from the new
    // place and skip or repeat parts. Removals elsewhere do not matter. If a
    // link of the chain broke, continue from the deepest node whose whole
    // chain up to the root is intact (nextNode() then descends into it again;
    // the nodes collected twice are dropped).
    const reposition = () => {
      if (chain === null) return;
      const last = chain.length - 1;
      if (last < 0 || chain[last][0] !== root) { walker.currentNode = root; done = new Set(out); return; }
      let k = last - 1; // the root itself may move; the walk stays inside it
      while (k >= 0 && chain[k][0].parentNode === chain[k][1] && !removedNodes.has(chain[k][0])) k--;
      if (k < 0) return;
      walker.currentNode = chain[k + 1][0];
      if (done === null) done = new Set(out);
    };
    return {
      step(deadline) {
        if (!root.isConnected) return true;
        reposition();
        limit = deadline;
        over = false;
        let k = 0;
        let n;
        while ((n = walker.nextNode())) {
          if (over) { record(); return false; } // sentinel, not a real match
          if (done === null || !done.has(n)) {
            out.push(n);
            if (done !== null) done.add(n);
          }
          if ((++k & 63) === 0 && performance.now() > limit) { record(); return false; }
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
    const budget = async () => {
      if (performance.now() < deadline) return true;
      await nextIdle();
      if (gen !== generation || stopped) return false;
      deadline = performance.now() + SLICE_MS;
      return true;
    };
    for (const r of roots) {
      // Before every root, so thousands of tiny roots (added Text nodes) do
      // not run in one task.
      if (!(await budget())) return false;
      const walk = beginCollect(r, nodes);
      if (!walk) continue;
      for (;;) {
        if (walk.step(deadline)) break;
        if (!(await budget())) return false;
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
  // main-world.js keeps its patches inert until told that this document has
  // wrappers. A DOM event reaches the other world synchronously.
  let armed = false;
  function arm() {
    if (armed) return;
    armed = true;
    try { window.dispatchEvent(new Event('h2p-armed')); } catch (e) { /* patches stay inert */ }
  }

  function annotateNode(node) {
    const parent = node.parentNode;
    if (!parent) return;
    arm();
    const wrapper = document.createElement('h2p-s');
    const holder = document.createElement('h2p-o');
    wrapper.setAttribute('data-m', String(mode));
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
    wrapper.setAttribute('data-m', String(mode));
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

  // Give the page's Text node back for `n` if it is a wrapper, or for every
  // wrapper inside it.
  function unwrapIn(n) {
    if (isTag(n, TAG)) unwrap(n);
    else if (n.nodeType === Node.ELEMENT_NODE) for (const w of n.querySelectorAll('h2p-s')) unwrap(w);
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
    if (!observer || stopped || !started) return;
    // The document, not documentElement: document.open() replaces the latter,
    // and an observer registration on the former survives.
    observer.observe(document, {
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
  // give their Text nodes back. One rendered in another mode (a clone or a
  // snapshot kept from before a mode change) is queued for re-rendering.
  // Runs inside mutateQuietly.
  function stripAdded(n, requeue) {
    const check = (w) => {
      if (isSkippedElement(w.parentElement)) {
        unwrap(w);
      } else {
        arm(); // a kept wrapper: the page-world patches must be active
        if (w.getAttribute('data-m') !== String(mode)) requeue(w);
      }
    };
    if (isTag(n, TAG)) {
      check(n);
    } else if (n.nodeType === Node.ELEMENT_NODE) {
      for (const w of n.querySelectorAll('h2p-s')) {
        if (w.parentNode) check(w);
      }
    }
  }

  // Off mode: nothing is annotated, so any wrapper that shows up (cloned,
  // restored from a snapshot, moved in from another document) is unwrapped.
  function onMutationsOff(mutations) {
    let found = null;
    for (const m of mutations) {
      if (m.type !== 'childList') continue;
      for (const n of m.addedNodes) if (n.isConnected) (found || (found = [])).push(n);
    }
    if (found) mutateQuietly(() => { for (const n of found) if (n.isConnected) unwrapIn(n); });
  }

  function onMutations(mutations) {
    if (contextDead()) return;
    if (working) {
      for (const m of mutations) {
        if (m.type === 'childList') for (const n of m.removedNodes) removedNodes.add(n);
      }
    }
    if (mode === 1) { onMutationsOff(mutations); return; }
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
              // A wrapper arriving alone (cloned, moved): stripAdded unwraps
              // it in a skipped place and re-renders it after a mode change.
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
        if (strip) for (const n of strip) if (n.isConnected) stripAdded(n, requeue);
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
  // characters of annotated (h2p-s) text. `parentOf(node)` and `nextOf(node)`
  // must be the native (unpatched) parentNode / nextSibling accessors of the
  // calling world: main-world.js patches the page-visible ones. Everything else
  // used here (childNodes, closest, querySelector*, nextElementSibling,
  // Range, TreeWalker, getComputedStyle) is not patched.
  const makeSelectionText = (parentOf, nextOf) => {
    // Computed display values that start a new line (block-level boxes).
    const BLOCK_DISPLAY = new Set([
      'block', 'flex', 'grid', 'list-item', 'table', 'table-row', 'table-caption',
      'table-row-group', 'table-header-group', 'table-footer-group', 'flow-root', '-webkit-box',
    ]);
    const OMIT = new Set(['script', 'style', 'noscript', 'template', 'head', 'title', 'h2p-o']);
    const COLLAPSE = /[ \t\n\r\f]+/g;

    // The child of `node` that is, or contains, `x` (null if x is not inside node).
    const childOf = (node, x) => {
      for (let p = parentOf(x); p !== null; x = p, p = parentOf(x)) {
        if (p === node) return x;
      }
      return null;
    };
    const elementParent = (n) => {
      const p = parentOf(n);
      return p !== null && p.nodeType === 1 ? p : null;
    };
    const inWrapper = (n) => {
      while (n !== null && n.nodeType !== 1) n = parentOf(n);
      return n !== null && n.closest('h2p-s') !== null;
    };

    // Does the range intersect an h2p-s element? Cost depends on the size of
    // the range only: the boundary containers are checked with closest(), then
    // the elements from the start boundary to the end boundary are walked.
    function touchesWrapper(r) {
      const sc = r.startContainer;
      const ec = r.endContainer;
      if (inWrapper(sc) || inWrapper(ec)) return true;
      const root = r.commonAncestorContainer;
      if (root.nodeType !== 1 && root.nodeType !== 9 && root.nodeType !== 11) return false;
      const w = document.createTreeWalker(root, 1); // elements only
      // The first element after the range end (null: none inside root). The
      // walk below stops there by identity, with no per-element comparison.
      let stop = null;
      const endChild = ec.childNodes[r.endOffset];
      if (endChild !== undefined) {
        w.currentNode = endChild;
        stop = endChild.nodeType === 1 ? endChild : w.nextNode();
      } else {
        // Nothing after the end boundary inside ec: continue after ec.
        w.currentNode = ec;
        while ((stop = w.nextSibling()) === null && w.parentNode() !== null);
      }
      let n = null;
      const child = sc.childNodes[r.startOffset];
      if (child !== undefined) {
        w.currentNode = child;
        n = child.nodeType === 1 ? child : w.nextNode();
      } else {
        // Nothing after the start boundary inside sc: continue after sc.
        w.currentNode = sc;
        while ((n = w.nextSibling()) === null && w.parentNode() !== null);
      }
      for (; n !== null && n !== stop; n = w.nextNode()) {
        if (n.localName === 'h2p-s') return true;
      }
      return false;
    }

    function selectionText(r) {
      const parts = [];
      let lineStart = true; // nothing yet, or just after a newline or tab
      let lastSp = false; // last char is a collapsible space
      let run = 0; // number of newlines at the end of the output
      let pending = 0; // newlines owed by block boundaries since the last text
      const wsCache = new Map();
      const wsOf = (el) => {
        if (!el) return 'normal';
        let v = wsCache.get(el);
        if (v === undefined) { v = getComputedStyle(el).whiteSpace; wsCache.set(el, v); }
        return v;
      };
      const emit = (s, collapsible) => {
        if (!s) return;
        if (pending > 0) {
          // Leading block breaks are dropped; others top up the newlines
          // already there (a <br> before </p> counts).
          if (parts.length && pending > run) parts.push('\n'.repeat(pending - run));
          pending = 0;
        }
        parts.push(s);
        let k = s.length;
        while (k > 0 && s.charCodeAt(k - 1) === 10) k--;
        run = k === 0 ? run + s.length : s.length - k;
        const c = s.charAt(s.length - 1);
        lineStart = c === '\n' || c === '\t';
        lastSp = collapsible && c === ' ';
      };
      const trimSp = () => {
        if (!lastSp) return;
        const p = parts.length - 1;
        parts[p] = parts[p].slice(0, -1);
        lastSp = lineStart = false;
      };
      // A block boundary wants `n` line breaks; adjacent ones merge to the maximum.
      const brk = (n) => { trimSp(); if (n > pending) pending = n; lineStart = true; };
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
      // character) the whole original text. Only a wrapper that holds a range
      // boundary (`partial`) needs its bases tested one by one.
      const wrapperText = (w, ctx, partial) => {
        let t = '';
        if (w.querySelector('rt')) {
          const bases = w.querySelectorAll('h2p-b');
          for (let i = 0; i < bases.length; i++) {
            if (!partial || r.intersectsNode(bases[i])) t += bases[i].getAttribute('data-c');
          }
        } else {
          const o = w.firstElementChild;
          if (o && o.localName === 'h2p-o') t = o.textContent;
        }
        add(t, wsOf(ctx));
      };
      const isCell = (el) => !!el && (el.localName === 'td' || el.localName === 'th');
      // Visit the children of `node` that the range intersects. The first and
      // last of them follow from the boundary containers (`hasStart`/`hasEnd`:
      // node is or contains the start/end container); every child between
      // them lies fully inside the range, so none needs intersectsNode().
      const walk = (node, ctx, hasStart, hasEnd) => {
        const kids = node.childNodes;
        let sk = null; // the child that is or contains the start container
        let ek = null;
        let first = null;
        let last = null;
        if (hasStart && node === sc) first = kids[so] || null;
        else if (hasStart && (sk = childOf(node, sc)) !== null) first = sk;
        else first = kids[0] || null;
        if (hasEnd && node === ec) last = eo > 0 ? kids[eo - 1] || null : null;
        else if (hasEnd && (ek = childOf(node, ec)) !== null) last = ek;
        else last = kids[kids.length - 1] || null;
        if (first === null || last === null) return;
        if (hasStart && hasEnd && node === sc && node === ec && so >= eo) return;
        for (let c = first; c !== null; c = nextOf(c)) {
          const isLast = c === last;
          const edge = c === sk || c === ek; // holds a range boundary
          if (c.nodeType === 3) {
            add(textOf(c), wsOf(ctx));
          } else if (c.nodeType === 1) {
            visit(c, ctx, c === sk, c === ek, edge);
          }
          if (isLast) break;
        }
      };
      const visit = (c, ctx, hasStart, hasEnd, edge) => {
        const ln = c.localName;
        if (ln === 'h2p-s') { wrapperText(c, ctx, edge); return; }
        if (OMIT.has(ln)) return;
        if (ln === 'br') { trimSp(); emit('\n', false); return; }
        // Text with no box (display:none anti-scrape text) is not selected.
        // checkVisibility() is false without a box; display: contents has
        // none either, but its children do, so that one is let through.
        const d = getComputedStyle(c).display;
        if (!c.checkVisibility() && d !== 'contents') return;
        const block = BLOCK_DISPLAY.has(d);
        if (block) brk(1);
        walk(c, c, hasStart, hasEnd);
        if (block) brk(ln === 'p' ? 2 : 1);
        if (isCell(c)) {
          const nx = c.nextElementSibling;
          if (isCell(nx) && r.intersectsNode(nx)) { trimSp(); emit('\t', false); }
        }
      };
      let root = r.commonAncestorContainer;
      if (root.nodeType === 9) root = root.documentElement;
      if (root.nodeType !== 1) {
        add(textOf(root), wsOf(elementParent(root)));
      } else {
        const w = root.closest('h2p-s');
        if (w) wrapperText(w, elementParent(w), true);
        else walk(root, root, true, true);
      }
      trimSp();
      const out = parts.join('');
      return out.endsWith('\n') ? out.slice(0, -1) : out;
    }

    return { touchesWrapper, selectionText };
  };
  // END SHARED
  const { touchesWrapper, selectionText } = makeSelectionText(
    (n) => n.parentNode, (n) => n.nextSibling);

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
  let startWanted = false; // the mode is known; the first pass may be scheduled
  let startQueued = false;
  let startTimer = null;

  // The page's own state at the first pass: wrappers that came with the page
  // (a restored snapshot, server-rendered markup) get the same treatment as
  // wrappers that arrive later.
  function adoptExisting() {
    if (mode === 1) { mutateQuietly(() => restoreAll(document)); return; }
    const root = document.documentElement;
    if (!root) return;
    mutateQuietly(() => stripAdded(root, (r) => pending.add(r)));
  }

  function beginStart() {
    if (startQueued) return;
    startQueued = true;
    clearTimeout(startTimer);
    window.removeEventListener('load', beginStart);
    document.removeEventListener('DOMContentLoaded', armStart);
    idle(() => {
      if (stopped || started) return;
      started = true;
      designOn = document.designMode === 'on';
      observeNow();
      adoptExisting();
      if (mode !== 1 && !designOn && document.body) schedule(document.body);
    });
  }
  function armStart() {
    if (!startQueued && !startTimer) startTimer = setTimeout(beginStart, START_FALLBACK_MS);
  }
  // Idempotent: the same listener functions are never added twice.
  function listenStart() {
    if (!startWanted || startQueued || started || stopped) return;
    if (document.readyState === 'complete') { beginStart(); return; }
    window.addEventListener('load', beginStart);
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', armStart);
    else armStart();
  }

  // Idempotent as well, since document.open() (and write()/writeln() after
  // load) removes every listener of the window and the document.
  function installListeners() {
    // Bubble phase on window: runs after the page's own copy handlers (and
    // document.oncopy), so pages that block copying or add a credit line win.
    window.addEventListener('copy', onCopy);
    for (const type of ['focusin', 'input', 'selectionchange', 'mousedown', 'keydown']) {
      document.addEventListener(type, checkDesignMode, true);
    }
  }

  // document.open() replaced documentElement (so the page's old content is
  // gone, and our listeners with it): put everything back. The mutation
  // observers survive; the new content arrives through them.
  function onRootReplaced() {
    if (contextDead()) return;
    installListeners();
    if (armed) {
      try { window.dispatchEvent(new Event('h2p-armed')); } catch (e) { /* patches stay inert */ }
    }
    listenStart();
  }

  function init() {
    observer = new MutationObserver(onMutations);
    rootWatcher = new MutationObserver((records) => {
      for (const m of records) {
        if (m.target === document) { onRootReplaced(); return; }
      }
    });
    rootWatcher.observe(document, { childList: true });
    installListeners();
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
        startWanted = true;
        listenStart();
      });
    } catch (e) {
      stop();
    }
  }

  init();
})();
