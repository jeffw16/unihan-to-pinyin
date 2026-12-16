// Runs in the page's own JS world (document_start). After annotation, the
// page's Text node sits inside <h2p-s><h2p-o>text</h2p-o>...</h2p-s>, so a
// framework that recorded the node would otherwise find a hidden parent, no
// siblings, and get NotFoundError from removeChild/insertBefore/replaceChild.
// These patches make the kept node look like it still sits where the page put
// it:
//   * removeChild / insertBefore / replaceChild given a kept node (or any node
//     in the holder) act on its wrapper.
//   * parentNode / parentElement of a kept node return the wrapper's parent;
//     nextSibling / previousSibling continue past the wrapper.
//   * nextSibling / previousSibling / firstChild / lastChild that would return
//     a wrapper return its kept Text node instead.
//   * Selection.prototype.toString returns the original characters when the
//     selection touches annotated text (they are CSS pseudo-content, which the
//     browser cannot select).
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

  const nativeRemove = NP.removeChild;
  const nativeInsert = NP.insertBefore;
  const nativeReplace = NP.replaceChild;
  const g = (name) => own(NP, name).get;
  const nParentNode = g('parentNode');
  const nParentElement = g('parentElement');
  const nNext = g('nextSibling');
  const nPrev = g('previousSibling');
  const nFirst = g('firstChild');
  const nLast = g('lastChild');
  const nNodeType = g('nodeType');
  const nLocalName = own(Element.prototype, 'localName').get;

  // All of these use native getters only (no recursion through the patches).
  const isTag = (n, ln) =>
    n !== null && apply(nNodeType, n, NOARGS) === 1 && apply(nLocalName, n, NOARGS) === ln;
  const parentOf = (n) => apply(nParentNode, n, NOARGS);
  const nextOf = (n) => apply(nNext, n, NOARGS);

  // The wrapper whose holder is the (native) parent `p`, or null.
  function wrapperOfHolder(p) {
    if (!isTag(p, 'h2p-o')) return null;
    const w = parentOf(p);
    return isTag(w, 'h2p-s') ? w : null;
  }

  // A wrapper reached as someone's child or sibling is shown as the Text node
  // the page gave us. `last` picks the last holder child (previousSibling,
  // lastChild) instead of the first.
  function unwrapped(x, last) {
    if (!isTag(x, 'h2p-s')) return x;
    const h = apply(nFirst, x, NOARGS);
    if (!isTag(h, 'h2p-o')) return x;
    const k = apply(last ? nLast : nFirst, h, NOARGS);
    return k === null ? x : k;
  }

  // If `child` is in a holder whose wrapper is a direct child of `self`,
  // return [wrapper, holder].
  function wrapperFor(self, child) {
    try {
      const h = parentOf(child);
      const w = wrapperOfHolder(h);
      if (w !== null && parentOf(w) === self) return [w, h];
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
    for (let c = apply(nFirst, holder, NOARGS); c !== null; c = nextOf(c)) {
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

  for (const name of Object.keys(patches)) {
    Object.defineProperty(NP, name, {
      value: patches[name],
      writable: true,
      configurable: true,
      enumerable: false,
    });
  }

  // Getters. Shapes (configurable/enumerable, no setter) are copied from the
  // native descriptors.
  const getters = {
    get parentNode() {
      const p = apply(nParentNode, this, NOARGS);
      if (p === null) return p;
      const w = wrapperOfHolder(p);
      return w === null ? p : parentOf(w);
    },
    get parentElement() {
      const p = apply(nParentElement, this, NOARGS);
      if (p === null) return p;
      const w = wrapperOfHolder(p);
      return w === null ? p : apply(nParentElement, w, NOARGS);
    },
    get nextSibling() {
      const n = apply(nNext, this, NOARGS);
      if (n !== null) return unwrapped(n, false);
      const w = wrapperOfHolder(apply(nParentNode, this, NOARGS));
      return w === null ? null : unwrapped(nextOf(w), false);
    },
    get previousSibling() {
      const n = apply(nPrev, this, NOARGS);
      if (n !== null) return unwrapped(n, true);
      const w = wrapperOfHolder(apply(nParentNode, this, NOARGS));
      return w === null ? null : unwrapped(apply(nPrev, w, NOARGS), true);
    },
    get firstChild() {
      return unwrapped(apply(nFirst, this, NOARGS), false);
    },
    get lastChild() {
      return unwrapped(apply(nLast, this, NOARGS), true);
    },
  };
  for (const name of Object.keys(getters)) {
    const d = own(NP, name);
    if (!d || !d.get) continue;
    Object.defineProperty(NP, name, {
      get: own(getters, name).get,
      set: d.set,
      configurable: d.configurable,
      enumerable: d.enumerable,
    });
  }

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

  // Selection.toString(): pages that build their own clipboard text from
  // getSelection().toString() (for example to append a credit line) would lose
  // the pseudo-content characters. Same text as the extension's copy handler.
  const SP = Selection.prototype;
  const selDesc = own(SP, 'toString');
  const nativeSelToString = selDesc.value;
  const selToString = {
    toString() {
      try {
        if (this.rangeCount > 0 && !this.isCollapsed && document.querySelector('h2p-s')) {
          const ae = document.activeElement;
          const tag = ae && apply(nLocalName, ae, NOARGS);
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
  Object.defineProperty(SP, 'toString', {
    value: selToString,
    writable: selDesc.writable,
    configurable: selDesc.configurable,
    enumerable: selDesc.enumerable,
  });
})();
