// @ts-nocheck — this function runs inside a page's frame (the DOM), never in Node: server.ts puts
// its source into the frame copy of an HTML page that has a settings block, next to SCROLL_SCRIPT.
export function frameSettings() {
  try {
    if (document.currentScript) document.currentScript.remove();
  } catch (e) {}
  if (parent === window) return;
  const el = [...document.querySelectorAll("script")].find((s) => (s.getAttribute("type") || "").toLowerCase() === "application/freym-settings");
  if (!el) return;
  let decl;
  try {
    decl = JSON.parse(el.textContent);
  } catch (e) {
    return;
  }
  if (!decl || typeof decl.params !== "object") return;
  const root = document.documentElement;
  const TOGGLE = { toggle: 1, boolean: 1, switch: 1 };
  // What the page had before the canvas wrote anything: a value taken off goes back to it.
  // If sendFrameHtml pre-applied settings in <head> before page scripts ran, reuse the original values it captured.
  const preOwn = window.__freymOwn;
  const own = preOwn && preOwn.style && preOwn.attr ? preOwn : { style: {}, attr: {} };
  if (!preOwn) {
    for (const p of Object.values(decl.params)) {
      if (p && p.var) own.style[p.var] = root.style.getPropertyValue(p.var);
      if (p && p.attr) own.attr[p.attr] = root.getAttribute("data-" + String(p.attr).replace(/^data-/, ""));
    }
  }
  const resolved = (values) => {
    const out = {};
    for (const [k, p] of Object.entries(decl.params)) {
      if (!p || typeof p !== "object") continue;
      const offered = (x) => !Array.isArray(p.options) || p.options.some((o) => String(o) === String(x));
      const has = values && Object.prototype.hasOwnProperty.call(values, k) && offered(values[k]);
      out[k] = has ? values[k] : p.default;
    }
    return out;
  };
  const set = (values) => {
    for (const [k, p] of Object.entries(decl.params)) {
      if (!p || typeof p !== "object") continue;
      // A value the page no longer offers (a settings clone's own values, kept since its options were renamed):
      // the page's own, never an attribute no rule reads.
      const offered = (x) => !Array.isArray(p.options) || p.options.some((o) => String(o) === String(x));
      const has = values && Object.prototype.hasOwnProperty.call(values, k) && offered(values[k]);
      const v = has ? values[k] : undefined;
      const toggle = TOGGLE[p.type];
      if (p.var && /^--[A-Za-z0-9_-]{1,60}$/.test(p.var)) {
        if (!has) {
          if (own.style[p.var]) root.style.setProperty(p.var, own.style[p.var]);
          else root.style.removeProperty(p.var);
        } else root.style.setProperty(p.var, toggle ? (v ? "1" : "0") : String(v));
      }
      if (p.attr) {
        const name = "data-" + String(p.attr).replace(/^data-/, "");
        if (!/^data-[a-z][a-z0-9-]{0,40}$/.test(name)) continue;
        if (!has) {
          if (own.attr[p.attr] == null) root.removeAttribute(name);
          else root.setAttribute(name, own.attr[p.attr]);
        } else root.setAttribute(name, toggle ? (v ? "true" : "false") : String(v));
      }
    }
    const cur = resolved(values);
    window.__freymSettings = cur;
    try {
      window.dispatchEvent(new CustomEvent("freym:settings", { detail: cur }));
    } catch (e) {}
  };
  if (!window.__freymSettings || typeof window.__freymSettings !== "object") {
    window.__freymSettings = resolved({});
  }
  const post = (m) => {
    try {
      parent.postMessage(m, "*");
    } catch (e) {}
  };
  addEventListener("message", (e) => {
    if (e.source !== parent) return;
    const d = e.data;
    if (!d || typeof d !== "object") return;
    if (d.freym === "settings-get") post({ freym: "settings", decl });
    if (d.freym === "settings-set" && d.values && typeof d.values === "object") set(d.values);
  });
  post({ freym: "settings", decl });
}
