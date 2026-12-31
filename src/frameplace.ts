// @ts-nocheck — this function runs inside a page's frame (the DOM), never in Node: server.ts puts
// its source into the frame copy of an HTML page, next to EDIT_SCRIPT.
/**
 * A block copied from a page (⌘C ⌘V, or dragged out of its page) shown in this page before it is
 * written (src/handpaste.ts). The parent sends the copy (its HTML, made by the server) and the
 * pointer; the copy goes in as the last child of the OUTERMOST positioned block under the pointer
 * (a hero section, not a background layer inside it; the body when there is none), with
 * `position: absolute` and a left / top that put it where the pointer says. It gets a width and a
 * height only when this page would draw it at another size than its own page did, and a z-index
 * only when another block of that container has one (it goes on top, as a new layer).
 *
 * Messages (only from the parent):
 *   edit-trial {rid, key, html, x, y, gx, gy, center, ow, oh} → {freym: "edit", rid, ok, into: {at,
 *     tag}, box, el, css} (or {ok: false, error}). The same key moves the same copy.
 *   edit-trial-end {key, stamps?, style?}: with stamps (the file has it now, at these offsets) the
 *     copy becomes a block of the page; without, it goes away. EDIT_SCRIPT's edit-apply moves the
 *     old stamps first.
 */
export function framePlace() {
  document.currentScript && document.currentScript.remove();
  if (parent === window) return;
  const A = "data-freym-at";
  const post = (m) => {
    try {
      parent.postMessage(m, "*");
    } catch (e) {}
  };
  const boxes = () => dispatchEvent(new CustomEvent("freym:boxes"));
  const INTO = new Set(["main", "section", "article", "aside", "header", "footer", "nav", "div", "figure", "li", "td", "th", "dd", "form", "fieldset", "details", "blockquote", "dialog", "search"]);
  const H = document.documentElement;
  const rect = (e) => {
    const r = e.getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  };
  let T = null; // { key, root }
  const drop = () => {
    if (T && T.root.parentNode) T.root.remove();
    T = null;
  };
  /** The outermost positioned block with a stamp under the point (never the copy itself), else the body. */
  const into = (x, y) => {
    const B = document.body;
    let best = null;
    let hit = null;
    for (const e of document.elementsFromPoint(x, y)) {
      if (T && (e === T.root || T.root.contains(e))) continue;
      hit = e;
      break;
    }
    for (let e = hit; e && e !== B && e !== H; e = e.parentElement) {
      if (!e.hasAttribute(A) || !INTO.has(e.tagName.toLowerCase())) continue;
      if (getComputedStyle(e).position !== "static") best = e;
    }
    return best || B;
  };
  const px = (n) => Math.round(n) + "px";
  const trial = (d) => {
    if (!document.body) return post({ freym: "edit", rid: d.rid, ok: false, error: "the page has no body" });
    if (!T || T.key !== d.key) {
      drop();
      const t = document.createElement("template");
      t.innerHTML = String(d.html || "");
      const root = t.content.firstElementChild;
      if (!root) return post({ freym: "edit", rid: d.rid, ok: false, error: "nothing to paste" });
      T = { key: d.key, root, base: root.getAttribute("style"), sized: false };
    }
    const root = T.root;
    const x = +d.x || 0;
    const y = +d.y || 0;
    const box = into(x, y);
    if (root.parentNode !== box) {
      box.appendChild(root);
      T.sized = false;
    }
    const st = root.style;
    if (!T.sized) {
      // Its own style again, then the place; a size only when this page draws it at another one.
      if (T.base == null) root.removeAttribute("style");
      else root.setAttribute("style", T.base);
      st.setProperty("position", "absolute");
      st.setProperty("left", "0px");
      st.setProperty("top", "0px");
      T.size = {};
      const ow = +d.ow;
      const oh = +d.oh;
      if (root instanceof HTMLElement && ow > 0 && oh > 0) {
        const c = getComputedStyle(root);
        const extraW = c.boxSizing === "border-box" ? 0 : parseFloat(c.paddingLeft) + parseFloat(c.paddingRight) + parseFloat(c.borderLeftWidth) + parseFloat(c.borderRightWidth);
        const extraH = c.boxSizing === "border-box" ? 0 : parseFloat(c.paddingTop) + parseFloat(c.paddingBottom) + parseFloat(c.borderTopWidth) + parseFloat(c.borderBottomWidth);
        if (Math.abs(root.offsetWidth - ow) > 0.5) T.size.width = px(Math.max(0, ow - extraW));
        if (Math.abs(root.offsetHeight - oh) > 0.5) T.size.height = px(Math.max(0, oh - extraH));
        for (const k in T.size) st.setProperty(k, T.size[k]);
      }
      // On top, as a new layer: over a block of that container with a z-index (an app window).
      let top = 0;
      for (const k of box.children) {
        if (k === root) continue;
        const z = parseInt(getComputedStyle(k).zIndex, 10);
        if (z > top) top = z;
      }
      const own = parseInt(getComputedStyle(root).zIndex, 10);
      if (top > 0 && !(own > top)) {
        T.size["z-index"] = String(top + 1);
        st.setProperty("z-index", T.size["z-index"]);
      }
      T.sized = true;
    }
    // Where its box is now, and where the pointer wants it: left / top move it there.
    const r = root.getBoundingClientRect();
    const wantX = d.center ? x - r.width / 2 : x - (+d.gx || 0);
    const wantY = d.center ? y - r.height / 2 : y - (+d.gy || 0);
    const left = (parseFloat(st.left) || 0) + wantX - r.left;
    const top = (parseFloat(st.top) || 0) + wantY - r.top;
    st.setProperty("left", px(left));
    st.setProperty("top", px(top));
    const css = { position: "absolute", left: px(left), top: px(top), ...T.size };
    const B = document.body;
    post({
      freym: "edit",
      rid: d.rid,
      ok: true,
      into: { at: box === B ? null : +box.getAttribute(A), tag: box.tagName.toLowerCase() },
      box: rect(box),
      el: rect(root),
      css,
    });
  };
  const end = (d) => {
    if (!T || T.key !== d.key) {
      if (Array.isArray(d.stamps)) location.reload(); // the file has it, this page does not: read it again
      return;
    }
    if (!Array.isArray(d.stamps)) return drop();
    const root = T.root;
    const els = [root, ...root.querySelectorAll("*")];
    T = null;
    if (els.length !== d.stamps.length) return location.reload();
    els.forEach((e, i) => e.setAttribute(A, String(+d.stamps[i])));
    if (typeof d.style === "string") root.setAttribute("style", d.style);
    else if (d.style === null) root.removeAttribute("style");
    boxes();
  };
  addEventListener("message", (ev) => {
    if (ev.source !== parent) return;
    const d = ev.data;
    if (!d || typeof d !== "object") return;
    if (d.freym === "edit-trial") return trial(d);
    if (d.freym === "edit-trial-end") return end(d);
  });
}
