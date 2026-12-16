// Runs in the page's own JS world (document_start). After annotation, the
// page's Text node sits inside <h2p-s><h2p-o>text</h2p-o>...</h2p-s>, so a
// framework that recorded the node would otherwise find a hidden parent, no
// siblings, and get NotFoundError from removeChild/insertBefore/replaceChild.
// These patches make the kept node look like it still sits where the page put
// it:
//   * removeChild / insertBefore / replaceChild given a kept node (or any node
//     in the holder) act on its wrapper; so do the node's own before / after /
//     replaceWith / remove.
//   * parentNode / parentElement of a kept node return the wrapper's parent;
//     nextSibling / previousSibling continue past the wrapper.
//   * nextSibling / previousSibling / firstChild / lastChild that would return
//     a wrapper return its kept Text node instead.
//   * Selection.prototype.toString returns the original characters when the
//     selection touches annotated text (they are CSS pseudo-content, which the
//     browser cannot select).
// Until content.js annotates something in this document (it then fires the
// 'h2p-armed' event) the getters and Selection.toString are plain pass-throughs
// to the native member; the methods cost a null check and a couple of native
// reads. document.open() is wrapped too, because it erases the event listener.
// Patched functions report "[native code]" from Function.prototype.toString.
// Not patched (too invasive): childNodes, children, querySelector* and the
// like still show the h2p-s wrapper; a framework that indexes into
// parent.childNodes by position sees the wrapper in place of its Text node.
// content.js runs in a separate (isolated) JS world, whose prototypes are not
// affected by anything here, so it keeps native semantics.
(() => {
  'use strict';
  const NP = Node.prototype;
  const apply = Reflect.apply;
  const NOARGS = Object.freeze([]);
  const own = Object.getOwnPropertyDescriptor;

  // Set by content.js (via an event, which crosses the world boundary
  // synchronously) just before it creates the first wrapper. A live
  // getElementsByTagName() collection would also tell, but any element insertion
  // invalidates it and the next read walks the whole document, which is far
  // too slow for getters that page code calls in loops.
  let armed = false;
  const onArmed = () => { armed = true; };
  window.addEventListener('h2p-armed', onArmed, true);
  let registerReg = null; // set below; document.open() calls it

  const nativeRemove = NP.removeChild;
  const nativeInsert = NP.insertBefore;
  const nativeReplace = NP.replaceChild;
  // Native getters, each as a function of one argument (the node). Binding
  // Function.prototype.call once keeps them immune to page code that later
  // replaces call / apply, and is about twice as fast as Reflect.apply here:
  // these run on every parentNode / nextSibling read the page makes.
  const callFn = Function.prototype.call;
  const g = (name) => callFn.bind(own(NP, name).get);
  const nParentNode = g('parentNode');
  const nParentElement = g('parentElement');
  const nNext = g('nextSibling');
  const nPrev = g('previousSibling');
  const nFirst = g('firstChild');
  const nLast = g('lastChild');
  const nNodeType = g('nodeType');
  const nLocalName = callFn.bind(own(Element.prototype, 'localName').get);

  // All of these use native getters only (no recursion through the patches).
  // The localName getter throws for anything but an Element (a Document or
  // fragment parent, a Text sibling), so nodeType is checked first: nothing
  // on these paths relies on a thrown exception.
  const doc = document; // documentElement.parentNode is the most common non-Element parent
  const isTag = (n, ln) =>
    n !== null && n !== doc && nNodeType(n) === 1 && nLocalName(n) === ln;
  const parentOf = (n) => nParentNode(n);
  const nextOf = (n) => nNext(n);

  // The wrapper whose holder is the (native) parent `p`, or null.
  function wrapperOfHolder(p) {
    if (!isTag(p, 'h2p-o')) return null;
    const w = parentOf(p);
    return isTag(w, 'h2p-s') ? w : null;
  }

  // A wrapper reached as someone's child or sibling is shown as the Text node
  // the page gave us. `last` picks the last holder child (previousSibling,
  // lastChild) instead of the first.
  // A wrapper whose holder is empty (the page moved the kept node away and
  // the extension has not cleaned up yet) is not shown at all: the walk goes
  // on to the next (previous) sibling.
  function unwrapped(x, last) {
    while (isTag(x, 'h2p-s')) {
      const h = nFirst(x);
      if (!isTag(h, 'h2p-o')) return x;
      const k = (last ? nLast : nFirst)(h);
      if (k !== null) return k;
      x = (last ? nPrev : nNext)(x);
    }
    return x;
  }

  // If `child` is in a holder whose wrapper is a direct child of `self`,
  // return [wrapper, holder]. A null or primitive child (insertBefore(x,
  // null) is the common one) answers at once; the try/catch only ever runs
  // for an argument that is no Node, which the native method then reports.
  function wrapperFor(self, child) {
    if (child === null || typeof child !== 'object') return null;
    try {
      const h = parentOf(child);
      const w = wrapperOfHolder(h);
      if (w !== null && parentOf(w) === self) return [w, h];
    } catch (e) {
      // not a node; let the native method report it
    }
    return null;
  }

  // The same for a kept node itself: [wrapper, holder, wrapper's parent]; the
  // parent is null when the page has detached the wrapper.
  function wrapperOfKept(k) {
    try {
      const h = parentOf(k);
      const w = wrapperOfHolder(h);
      if (w !== null) return [w, h, parentOf(w)];
    } catch (e) {
      // not a node; let the native method report it
    }
    return null;
  }

  // Between a page mutation such as t.splitText(), t.after(x) or t.before(x)
  // and our repair, the holder holds more than `child`. Move those other nodes
  // out next to the wrapper in order, so the redirected operation affects only
  // `child` and nothing is lost or misplaced.
  function evacuate(w, holder, child) {
    const parent = parentOf(w);
    const before = [];
    const after = [];
    let seen = false;
    for (let c = nFirst(holder); c !== null; c = nextOf(c)) {
      if (c === child) seen = true;
      else (seen ? after : before).push(c);
    }
    for (const c of before) apply(nativeInsert, parent, [c, w]);
    const ref = nextOf(w);
    for (const c of after) apply(nativeInsert, parent, [c, ref]);
  }

  const patches = {
    removeChild(child) {
      const m = arguments.length >= 1 ? wrapperFor(this, child) : null;
      if (!m) return apply(nativeRemove, this, arguments);
      evacuate(m[0], m[1], child);
      apply(nativeRemove, this, [m[0]]); // detach the wrapper
      apply(nativeRemove, m[1], [child]); // and hand the page its Text node back, detached
      return child;
    },
    insertBefore(node, child) {
      const m = arguments.length >= 2 ? wrapperFor(this, child) : null;
      if (!m) return apply(nativeInsert, this, arguments);
      evacuate(m[0], m[1], child);
      return apply(nativeInsert, this, [node, m[0]]);
    },
    replaceChild(node, child) {
      const m = arguments.length >= 2 ? wrapperFor(this, child) : null;
      if (!m) return apply(nativeReplace, this, arguments);
      evacuate(m[0], m[1], child);
      apply(nativeReplace, this, [node, m[0]]);
      // If the page replaced the node with itself it already left the holder.
      if (parentOf(child) === m[1]) apply(nativeRemove, m[1], [child]);
      return child;
    },
  };

  // ChildNode methods of a kept Text node (Svelte, for one, uses anchor.before(x)).
  // The wrapper is an Element, so Element's natives do the work on it; the
  // arguments (nodes and strings, any number) are passed through untouched.
  const CDP = CharacterData.prototype;
  const EP = Element.prototype;
  const nCd = (name) => own(CDP, name).value;
  const nEl = (name) => own(EP, name).value;
  const nCdBefore = nCd('before');
  const nCdAfter = nCd('after');
  const nCdReplaceWith = nCd('replaceWith');
  const nCdRemove = nCd('remove');
  const nElBefore = nEl('before');
  const nElAfter = nEl('after');
  const nElReplaceWith = nEl('replaceWith');
  const nElRemove = nEl('remove');
  // With a detached wrapper (the page cleared the parent) the kept node has
  // no parent as far as the page can tell, so before / after / replaceWith do
  // nothing, as they do natively; falling through would move the page's nodes
  // into the hidden holder.
  const childNodeMethods = {
    before() {
      const m = wrapperOfKept(this);
      if (!m) return apply(nCdBefore, this, arguments);
      if (m[2] === null) return undefined;
      evacuate(m[0], m[1], this);
      return apply(nElBefore, m[0], arguments);
    },
    after() {
      const m = wrapperOfKept(this);
      if (!m) return apply(nCdAfter, this, arguments);
      if (m[2] === null) return undefined;
      evacuate(m[0], m[1], this);
      return apply(nElAfter, m[0], arguments);
    },
    replaceWith() {
      const m = wrapperOfKept(this);
      if (!m) return apply(nCdReplaceWith, this, arguments);
      if (m[2] === null) return undefined;
      evacuate(m[0], m[1], this);
      apply(nElReplaceWith, m[0], arguments);
      // Unless the page put the node itself back, it ends up detached.
      if (parentOf(this) === m[1]) apply(nativeRemove, m[1], [this]);
    },
    remove() {
      const m = wrapperOfKept(this);
      if (!m || m[2] === null) return apply(nCdRemove, this, arguments);
      evacuate(m[0], m[1], this);
      apply(nElRemove, m[0], NOARGS); // detach the wrapper
      apply(nativeRemove, m[1], [this]); // and the node from it
    },
  };

  // Everything we replace is made to look native: same property attributes as
  // the native member, and "[native code]" source text (see below).
  const disguised = [];
  const define = (target, name, fn) => {
    const d = own(target, name);
    Object.defineProperty(target, name, {
      value: fn,
      writable: d.writable,
      configurable: d.configurable,
      enumerable: d.enumerable,
    });
    disguised.push(fn);
  };
  for (const name of Object.keys(patches)) define(NP, name, patches[name]);
  for (const name of Object.keys(childNodeMethods)) define(CDP, name, childNodeMethods[name]);

  // document.open() erases the window's event listeners, which would leave
  // the 'h2p-armed' listener gone and the getters never armed. Register it
  // again afterwards (the same listener, so no duplicate).
  const openHolder = {
    open() {
      try {
        return apply(nativeOpen, this, arguments);
      } finally {
        window.addEventListener('h2p-armed', onArmed, true);
        if (registerReg !== null) registerReg();
      }
    },
  };
  const nativeOpen = own(Document.prototype, 'open').value;
  define(Document.prototype, 'open', openHolder.open);

  // Getters (gated by `armed`, since page code calls them in tight loops;
  // the methods above need no gate: after the null check their cost is a few
  // native reads). Shapes (configurable/enumerable, no setter) are copied from the
  // native descriptors. While nothing is annotated (`armed` is false) each one
  // is a single native read; afterwards the parent is read once, and only an
  // Element parent is asked for its name.
  const getters = {
    get parentNode() {
      const p = nParentNode(this);
      if (!armed || p === null) return p;
      const w = wrapperOfHolder(p);
      return w === null ? p : parentOf(w);
    },
    get parentElement() {
      const p = nParentElement(this);
      if (!armed || p === null) return p;
      const w = wrapperOfHolder(p);
      return w === null ? p : nParentElement(w);
    },
    get nextSibling() {
      const n = nNext(this);
      if (!armed) return n;
      if (n !== null) return unwrapped(n, false);
      const w = wrapperOfHolder(nParentNode(this));
      return w === null ? null : unwrapped(nextOf(w), false);
    },
    get previousSibling() {
      const n = nPrev(this);
      if (!armed) return n;
      if (n !== null) return unwrapped(n, true);
      const w = wrapperOfHolder(nParentNode(this));
      return w === null ? null : unwrapped(nPrev(w), true);
    },
    get firstChild() {
      const c = nFirst(this);
      return armed ? unwrapped(c, false) : c;
    },
    get lastChild() {
      const c = nLast(this);
      return armed ? unwrapped(c, true) : c;
    },
  };
  for (const name of Object.keys(getters)) {
    const d = own(NP, name);
    if (!d || !d.get) continue;
    const fn = own(getters, name).get;
    Object.defineProperty(NP, name, {
      get: fn,
      set: d.set,
      configurable: d.configurable,
      enumerable: d.enumerable,
    });
    disguised.push(fn);
  }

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
  const { touchesWrapper, selectionText } = makeSelectionText(parentOf, nextOf);

  // Selection.toString(): pages that build their own clipboard text from
  // getSelection().toString() (for example to append a credit line) would lose
  // the pseudo-content characters. Same text as the extension's copy handler.
  const SP = Selection.prototype;
  const selDesc = own(SP, 'toString');
  const nativeSelToString = selDesc.value;
  const selToString = {
    toString() {
      try {
        if (armed && this.rangeCount > 0 && !this.isCollapsed) {
          const ae = document.activeElement;
          const tag = ae && nLocalName(ae);
          if (tag !== 'input' && tag !== 'textarea') {
            const r = this.getRangeAt(0);
            if (touchesWrapper(r)) return selectionText(r);
          }
        }
      } catch (e) {
        // fall back to the native text
      }
      return apply(nativeSelToString, this, arguments);
    },
  }.toString;
  define(SP, 'toString', selToString);

  // Function.prototype.toString must not give the patches away. Patched
  // functions answer with the text a native function has; the replacement
  // itself is listed too. Everything else goes to the original.
  //
  // This script also runs in same-origin about:blank / srcdoc frames (see
  // manifest.json), and a page can ask a frame's toString about a function of
  // its parent (or the other way round). So each frame hands its list of
  // patched functions to its ancestors, and takes theirs, in an event the page
  // never sees (a capturing window listener installed before any page script
  // runs, which stops the event). A cross-origin ancestor is not reachable and
  // is skipped.
  const FP = Function.prototype;
  const nativeFnToString = FP.toString;
  const fakeSource = new WeakMap();
  const mapGet = WeakMap.prototype.get;
  const foreign = []; // WeakRefs to the lists of related frames
  const sourceOf = (fn) => {
    let s = apply(mapGet, fakeSource, [fn]);
    if (s !== undefined) return s;
    for (let i = 0; i < foreign.length; i++) {
      const m = foreign[i].deref();
      if (m !== undefined && (s = apply(mapGet, m, [fn])) !== undefined) return s;
    }
    return undefined;
  };
  const fnToString = {
    toString() {
      const s = sourceOf(this);
      return s === undefined ? apply(nativeFnToString, this, arguments) : s;
    },
  }.toString;
  disguised.push(fnToString);
  for (const fn of disguised) {
    WeakMap.prototype.set.call(fakeSource, fn, 'function ' + fn.name + '() { [native code] }');
  }
  define(FP, 'toString', fnToString);

  const REG = 'h2p-reg';
  const nativeDispatch = EventTarget.prototype.dispatchEvent;
  const known = (m) => { // is `m` a WeakMap (of any frame)?
    try { apply(mapGet, m, [onReg]); return true; } catch (e) { return false; }
  };
  function onReg(e) {
    e.stopImmediatePropagation();
    const d = e.detail;
    if (d === null || typeof d !== 'object') return;
    try {
      const mine = [fakeSource];
      for (let i = 0; i < foreign.length; i++) {
        const m = foreign[i].deref();
        if (m !== undefined) mine.push(m);
      }
      if (known(d.map)) foreign.push(new WeakRef(d.map));
      d.reply = mine;
    } catch (err) {
      // not ours
    }
  }
  registerReg = () => window.addEventListener(REG, onReg, true);
  registerReg();
  try {
    for (let w = window; w.parent !== w;) {
      w = w.parent;
      const ev = new CustomEvent(REG, { detail: { map: fakeSource, reply: null } });
      apply(nativeDispatch, w, [ev]); // throws for a cross-origin ancestor
      const reply = ev.detail.reply;
      if (reply !== null) for (let i = 0; i < reply.length; i++) foreign.push(new WeakRef(reply[i]));
    }
  } catch (e) {
    // no (same-origin) ancestor to tell
  }
})();
