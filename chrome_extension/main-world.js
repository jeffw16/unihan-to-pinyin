// Runs in the page's own JS world. After annotation, the page's Text node sits
// inside <h2p-s><h2p-o>text</h2p-o>...</h2p-s>, so a framework calling
// parent.removeChild(text) / insertBefore(x, text) / replaceChild(x, text) on
// the node it recorded would hit NotFoundError. These patches redirect such
// calls to the wrapper, so the page's expectation holds. Everything else is
// native behaviour.
(() => {
  'use strict';
  const NP = Node.prototype;
  const nativeRemove = NP.removeChild;
  const nativeInsert = NP.insertBefore;
  const nativeReplace = NP.replaceChild;
  const apply = Reflect.apply;

  // If `child` is a kept Text node whose wrapper is a direct child of `self`,
  // return [wrapper, holder].
  function wrapperFor(self, child) {
    try {
      const h = child && child.parentNode;
      if (h && h.nodeName === 'H2P-O') {
        const w = h.parentNode;
        if (w && w.nodeName === 'H2P-S' && w.parentNode === self) return [w, h];
      }
    } catch (e) {
      // not a node; let the native method report it
    }
    return null;
  }

  const patches = {
    removeChild(child) {
      const m = arguments.length >= 1 ? wrapperFor(this, child) : null;
      if (!m) return apply(nativeRemove, this, arguments);
      apply(nativeRemove, this, [m[0]]); // detach the wrapper
      apply(nativeRemove, m[1], [child]); // and hand the page its Text node back, detached
      return child;
    },
    insertBefore(node, child) {
      const m = arguments.length >= 2 ? wrapperFor(this, child) : null;
      if (!m) return apply(nativeInsert, this, arguments);
      return apply(nativeInsert, this, [node, m[0]]);
    },
    replaceChild(node, child) {
      const m = arguments.length >= 2 ? wrapperFor(this, child) : null;
      if (!m) return apply(nativeReplace, this, arguments);
      apply(nativeReplace, this, [node, m[0]]);
      // If the page replaced the node with itself it already left the holder.
      if (child.parentNode === m[1]) apply(nativeRemove, m[1], [child]);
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
})();
