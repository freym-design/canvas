// @ts-nocheck — this function runs inside a page's frame (the DOM), never in Node: server.ts puts
// its source into the frame copy of an HTML page, next to EDIT_SCRIPT.
/**
 * Typing in a block of a live page (the Edit tool, E: a double click or Enter on a block with
 * words). The block becomes editable as plain text; Enter, Esc, Tab or a click outside ends it.
 * Then the block gets the tags it had back (the browser may add or drop some while you type), and
 * the parent hears the words of each text node, old and new, in the order the file has them
 * (src/handedit.ts editText). Only text nodes whose parent has a stamp count: the file has those.
 *
 * Messages (only from the parent): edit-text {rid, at, x, y, all} → {freym: "edit", rid, ok, old};
 * edit-text-end {save}; edit-text-set {at, values} (an undo of typed words); out: edit-text-done.
 */
export function frameText() {
  document.currentScript && document.currentScript.remove();
  if (parent === window) return;
  const A = "data-freym-at";
  const post = (m) => {
    try {
      parent.postMessage(m, "*");
    } catch (e) {}
  };
  const byAt = (at) => document.querySelector("[" + A + '="' + +at + '"]');
  // EDIT_SCRIPT sends the boxes again (the block grows while you type).
  const boxes = () => dispatchEvent(new CustomEvent("freym:boxes"));
  // The text nodes the file has: an empty one never (the parser makes none), unless `empty`.
  const texts = (e, empty) => {
    const out = [];
    const w = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) if ((empty || n.data) && n.parentElement && n.parentElement.hasAttribute(A)) out.push(n);
    return out;
  };
  // Typing and deleting only: no new lines, no bold, no dropped pictures.
  const OK = /^(insertText|insertReplacementText|insertCompositionText|insertFromComposition|deleteCompositionText|deleteByComposition|insertFromPaste|deleteContent|deleteContentBackward|deleteContentForward|deleteWordBackward|deleteWordForward|deleteSoftLineBackward|deleteSoftLineForward|deleteHardLineBackward|deleteHardLineForward|deleteByCut|historyUndo|historyRedo)$/;
  let S = null;
  const onKey = (ev) => {
    if (!S) return;
    ev.stopImmediatePropagation(); // the page's own keys stay out
    if (ev.type !== "keydown" || ev.isComposing) return;
    if (ev.key === "Enter" || ev.key === "Escape" || ev.key === "Tab") {
      ev.preventDefault();
      end(true);
    } else if ((ev.metaKey || ev.ctrlKey) && /^[biu]$/i.test(ev.key)) ev.preventDefault();
  };
  const onBefore = (ev) => {
    if (S && !OK.test(ev.inputType)) ev.preventDefault();
  };
  const onPaste = (ev) => {
    if (!S) return;
    ev.preventDefault();
    const t = ((ev.clipboardData && ev.clipboardData.getData("text/plain")) || "").replace(/\s+/g, " ");
    if (t) document.execCommand("insertText", false, t);
  };
  const onInput = () => S && boxes();
  const onBlur = () => S && end(true);
  const onDrop = (ev) => S && ev.preventDefault();
  const onStop = (ev) => {
    if (!S) return;
    ev.preventDefault();
    ev.stopImmediatePropagation();
  };
  const KEYS = ["keydown", "keyup", "keypress"];
  const STOPS = ["click", "auxclick", "submit"];
  const on = (add) => {
    const f = add ? addEventListener : removeEventListener;
    for (const k of KEYS) f(k, onKey, true);
    for (const k of STOPS) f(k, onStop, true);
    f("beforeinput", onBefore, true);
    f("paste", onPaste, true);
    f("input", onInput, true);
    f("drop", onDrop, true);
    f("blur", onBlur);
  };
  /** The typed words of each original text node, also when the browser split, merged or dropped some. */
  const read = (e, nodes, old) => {
    const idx = new Map(nodes.map((n, i) => [n, i]));
    const vals = nodes.map(() => "");
    let last = -1;
    let lead = "";
    const w = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      const i = idx.get(n);
      if (i !== undefined) {
        vals[i] = lead + n.data;
        lead = "";
        last = i;
      } else if (last >= 0) vals[last] += n.data;
      else lead += n.data;
    }
    if (lead && nodes.length) {
      // No original node is left (select all, then type): the words go to the first one with words.
      const i = Math.max(0, old.findIndex((v) => v.trim()));
      vals[i] = lead + vals[i];
    }
    return vals;
  };
  /** A space the browser typed as U+00A0 (to keep it seen) is a space; one the file had stays. */
  const clean = (o, v) => {
    if (o === v) return v;
    let a = 0;
    while (a < o.length && a < v.length && o[a] === v[a]) a++;
    let b = 0;
    while (b < o.length - a && b < v.length - a && o[o.length - 1 - b] === v[v.length - 1 - b]) b++;
    return v.slice(0, a) + v.slice(a, v.length - b).replace(/ /g, " ") + v.slice(v.length - b);
  };
  const end = (save) => {
    const s = S;
    if (!s) return;
    S = null;
    on(false);
    const e = s.e;
    e.removeEventListener("blur", onBlur);
    const now = texts(e);
    const els = [...e.querySelectorAll("*")];
    const same = now.length === s.nodes.length && now.every((n, i) => n === s.nodes[i]) && els.length === s.els.length && els.every((x, i) => x === s.els[i]);
    let vals = !save ? s.old : same ? now.map((n) => n.data) : read(e, s.nodes, s.old);
    vals = vals.map((v, i) => clean(s.old[i], v));
    let nodes = s.nodes;
    if (!same) {
      e.replaceChildren(...s.kids); // the tags as the file has them (its text nodes as they were)
      nodes = texts(e);
    }
    // A node typed empty stays in the page (an undo fills it again); texts() skips it, as the file has none.
    nodes.forEach((n, i) => {
      if (i < vals.length && n.data !== vals[i]) n.data = vals[i];
    });
    if (s.ce == null) e.removeAttribute("contenteditable");
    else e.setAttribute("contenteditable", s.ce);
    if (s.style == null) e.removeAttribute("style");
    else e.setAttribute("style", s.style);
    try {
      getSelection().removeAllRanges();
    } catch (_) {}
    e.blur();
    boxes();
    post({ freym: "edit-text-done", at: s.at, old: s.old, new: vals, changed: vals.some((v, i) => v !== s.old[i]) });
  };
  const start = (d) => {
    if (S) end(true);
    const e = byAt(d.at);
    if (!e) return post({ freym: "edit", rid: d.rid, ok: false });
    const nodes = texts(e);
    S = {
      e,
      at: +d.at,
      nodes,
      old: nodes.map((n) => n.data),
      kids: [...e.childNodes].map((n) => n.cloneNode(true)),
      els: [...e.querySelectorAll("*")],
      ce: e.getAttribute("contenteditable"),
      style: e.getAttribute("style"),
    };
    try {
      e.contentEditable = "plaintext-only";
    } catch (_) {}
    if (e.contentEditable !== "plaintext-only") e.contentEditable = "true";
    e.style.setProperty("user-select", "text");
    e.style.setProperty("-webkit-user-select", "text");
    e.style.setProperty("cursor", "text");
    e.style.setProperty("outline", "none");
    e.focus({ preventScroll: true });
    let r = null;
    if (!d.all) {
      try {
        if (document.caretPositionFromPoint) {
          const p = document.caretPositionFromPoint(+d.x, +d.y);
          if (p) {
            r = document.createRange();
            r.setStart(p.offsetNode, p.offset);
          }
        } else if (document.caretRangeFromPoint) r = document.caretRangeFromPoint(+d.x, +d.y);
      } catch (_) {
        r = null;
      }
      if (r && !e.contains(r.startContainer)) r = null;
    }
    if (!r) {
      r = document.createRange();
      r.selectNodeContents(e);
    }
    const sel = getSelection();
    if (sel) {
      sel.removeAllRanges();
      sel.addRange(r);
    }
    on(true);
    e.addEventListener("blur", onBlur);
    post({ freym: "edit", rid: d.rid, ok: true, old: S.old });
  };
  addEventListener("message", (ev) => {
    if (ev.source !== parent) return;
    const d = ev.data;
    if (!d || typeof d !== "object") return;
    if (d.freym === "edit-text-read") {
      const e = byAt(d.at);
      if (!e) return post({ freym: "edit", rid: d.rid, ok: false });
      return post({ freym: "edit", rid: d.rid, ok: true, old: texts(e).map((n) => n.data) });
    }
    if (d.freym === "edit-text") return start(d);
    if (d.freym === "edit-text-end") return end(d.save !== false);
    if (d.freym === "edit-text-set") {
      const e = byAt(d.at);
      const v = Array.isArray(d.values) ? d.values : null;
      if (!e || !v) return;
      // With the nodes typed empty (an undo fills them again), else without; else the page reloads.
      let n = texts(e, true);
      if (n.length !== v.length) n = texts(e);
      if (n.length !== v.length) return location.reload();
      n.forEach((t, i) => {
        if (t.data !== String(v[i])) t.data = String(v[i]);
      });
      boxes();
    }
  });
}
