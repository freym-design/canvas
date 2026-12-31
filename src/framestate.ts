// @ts-nocheck — this function runs inside a page's frame (the DOM), never in Node: server.ts puts its
// source into the frame copy of every HTML page, next to SCROLL_SCRIPT.
export function frameState() {
  try {
    if (document.currentScript) document.currentScript.remove();
  } catch (e) {}
  if (parent === window) return;
  const post = (m) => {
    try {
      parent.postMessage(m, "*");
    } catch (e) {}
  };
  const H = document.documentElement;
  const B = () => document.body;
  let dirty = false;
  // A click that follows a link can lose its message while its page goes away: the frame keeps its last one
  // (sessionStorage, under this frame's own name, which a navigation in the frame keeps) and sends it again
  // when the next page loads, within 5 s; the canvas drops a click whose id it has.
  let key = "";
  try {
    if (!window.name) window.name = "freym-" + Math.random().toString(36).slice(2, 10);
    key = "freym-click:" + window.name.slice(0, 80);
    const last = JSON.parse(sessionStorage.getItem(key) || "null");
    sessionStorage.removeItem(key);
    if (last && Date.now() - last.at < 5000 && last.m && last.m.freym === "click") post(last.m);
  } catch (e) {}
  const send = (m) => {
    m.id = Math.random().toString(36).slice(2, 12);
    post(m);
    try {
      if (key) sessionStorage.setItem(key, JSON.stringify({ at: Date.now(), m }));
    } catch (e) {}
  };
  // Fields whose value never leaves the page: one that was a password once (a «show» button makes it a text
  // field) and one that `autocomplete` names as a password, a card or a one-time code. A page may also put a new field in
  // its place, so its id, its name and its place count too. The names are kept for the next page of this frame: a form
  // with no method puts its fields into the address.
  const SECRET = /password|cc-|one-time-code/i;
  const hidden = new WeakSet();
  const marks = new Set();
  const names = new Set();
  const mark = (el) => {
    hidden.add(el);
    if (el.id) marks.add("#" + el.id);
    marks.add(sel(el));
    if (el.name) names.add(String(el.name));
  };
  const secret = (el) => {
    if (hidden.has(el)) return true;
    if (String(el.type || "").toLowerCase() === "password" || SECRET.test(el.getAttribute("autocomplete") || "")) mark(el);
    else if ((el.id && marks.has("#" + el.id)) || (el.name && names.has(String(el.name))) || marks.has(sel(el))) hidden.add(el);
    return hidden.has(el);
  };
  /** An address without the values of those fields. */
  const clean = (href) => {
    try {
      const u = new URL(href);
      const gone = [...u.searchParams.keys()].filter((k) => names.has(k));
      for (const k of gone) u.searchParams.delete(k);
      return gone.length ? u.href : href;
    } catch (e) {
      return href;
    }
  };
  const where = () => clean(location.href);
  // The same selector rules as SCROLL_SCRIPT's pins: an id that is unique, else tags with two classes and nth-of-type.
  const sel = (e) => {
    const o = [];
    let top = false;
    for (; e && e.nodeType === 1 && o.length < 8; e = e.parentElement) {
      if (e === B() || e === H) {
        top = true;
        break;
      }
      if (e.id && document.querySelectorAll("#" + CSS.escape(e.id)).length === 1) {
        o.unshift("#" + CSS.escape(e.id));
        return o.join(" > ");
      }
      let s = e.tagName.toLowerCase();
      s += [...e.classList].slice(0, 2).map((c) => "." + CSS.escape(c)).join("");
      const sib = e.parentElement ? [...e.parentElement.children].filter((x) => x.tagName === e.tagName) : [];
      if (sib.length > 1) s += ":nth-of-type(" + (sib.indexOf(e) + 1) + ")";
      o.unshift(s);
    }
    return (top ? "body > " : "") + o.join(" > ");
  };
  const words = (e) =>
    String((!secret(e) && e.innerText) || e.getAttribute("aria-label") || e.getAttribute("alt") || e.getAttribute("title") || e.getAttribute("placeholder") || e.getAttribute("name") || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 60);
  // What a click means: the nearest thing made to be pressed, else the element itself.
  const ACT = "a,button,label,summary,select,input,textarea,[role=button],[role=tab],[role=link],[role=menuitem],[role=option],[role=switch],[role=checkbox],[role=radio],[onclick],[tabindex]";
  const C = { capture: true, passive: true };
  // The secret fields are found before the page's own handler of a press can change them, and when it changes them later.
  const scan = () => {
    for (const el of document.querySelectorAll("input[type=password i],input[autocomplete],textarea[autocomplete],select[autocomplete]")) secret(el);
  };
  try {
    const kept = key.replace("click", "hidden");
    for (const k of JSON.parse((key && sessionStorage.getItem(kept)) || "[]")) names.add(String(k));
    addEventListener("pagehide", () => {
      try {
        if (key && names.size) sessionStorage.setItem(kept, JSON.stringify([...names]));
      } catch (e) {}
    });
  } catch (e) {}
  scan();
  for (const k of ["pointerdown", "click", "focusin"]) addEventListener(k, scan, C);
  try {
    new MutationObserver((list) => {
      for (const m of list) if (m.oldValue && (m.attributeName === "type" ? /^password$/i : SECRET).test(m.oldValue)) mark(m.target);
    }).observe(document, { subtree: true, attributes: true, attributeOldValue: true, attributeFilter: ["type", "autocomplete"] });
  } catch (e) {}
  // A click makes the page dirty only when the DOM changes in the second after it (a tab, a menu, a class).
  let watch = null;
  let stop = 0;
  const armed = () => {
    if (dirty) return;
    clearTimeout(stop);
    if (!watch)
      try {
        watch = new MutationObserver(() => {
          dirty = true;
          watch.disconnect();
          watch = null;
          clearTimeout(stop);
        });
        watch.observe(H, { subtree: true, childList: true, attributes: true, characterData: true });
      } catch (err) {
        dirty = true;
        return;
      }
    stop = setTimeout(() => {
      if (watch) watch.disconnect();
      watch = null;
    }, 1000);
  };
  addEventListener(
    "click",
    (e) => {
      if (!e.isTrusted) return;
      armed();
      let t = e.target;
      if (t && t.nodeType !== 1) t = t.parentElement;
      if (!t || t === H || t === B()) return send({ freym: "click", kind: "click", sel: "body", text: "", href: where() });
      const el = (t.closest && t.closest(ACT)) || t;
      send({ freym: "click", kind: "click", sel: sel(el), text: words(el), href: where() });
    },
    C,
  );
  // A field's new value (a checkbox or a radio is its click; the value of a secret field is never sent).
  addEventListener(
    "change",
    (e) => {
      if (!e.isTrusted) return;
      dirty = true;
      const el = e.target;
      if (!el || el.nodeType !== 1) return;
      const type = String(el.type || "").toLowerCase();
      if (/^(checkbox|radio|file|button|submit|reset|image)$/.test(type)) return;
      const hide = secret(el);
      let value;
      if (hide) value = "(hidden)";
      else if (el.tagName === "SELECT") value = [...el.selectedOptions].map((o) => o.text.trim()).join(", ");
      else value = String(el.value == null ? "" : el.value);
      send({ freym: "click", kind: "change", sel: sel(el), text: words(el), value: value.replace(/\s+/g, " ").slice(0, 60), href: where() });
      // Raw field value for live shared-link mirror (never a secret field; keeps freym:"click" untouched for comment state).
      if (!hide) {
        post({ freym: "live-change", sel: sel(el), value: String(el.value == null ? "" : el.value).slice(0, 200) });
      }
    },
    C,
  );
  // Live field input (sliders, text fields, textareas) for shared-link mirror; throttled ~50 ms, never a secret field.
  let inTimer = 0;
  let inPending = null;
  const flushInput = () => {
    inTimer = 0;
    if (!inPending) return;
    const m = inPending;
    inPending = null;
    post(m);
  };
  // Typing and toggles change the page too (`change` comes only when a field loses the focus).
  for (const k of ["input", "toggle", "submit", "reset"])
    addEventListener(
      k,
      (e) => {
        if (!e.isTrusted) return;
        dirty = true;
        if (k === "input") {
          const el = e.target;
          if (!el || el.nodeType !== 1 || !/^(INPUT|TEXTAREA)$/.test(el.tagName)) return;
          const type = String(el.type || "").toLowerCase();
          if (/^(file|checkbox|radio|button|submit|reset|image)$/.test(type) || secret(el)) return;
          inPending = { freym: "live-input", sel: sel(el), value: String(el.value == null ? "" : el.value).slice(0, 200) };
          if (!inTimer) inTimer = setTimeout(flushInput, 50);
        }
      },
      C,
    );
  addEventListener(
    "keydown",
    (e) => {
      const t = e.target;
      if (e.isTrusted && t && t.nodeType === 1 && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) dirty = true;
    },
    C,
  );

  /** The page as it is now: a copy of the DOM with the live state of its fields, no scripts. */
  const snapshot = () => {
    const live = H.querySelectorAll("input,textarea,select,canvas,style");
    const copy = H.cloneNode(true);
    const twin = copy.querySelectorAll("input,textarea,select,canvas,style");
    for (let i = 0; i < live.length && i < twin.length; i++) {
      const a = live[i];
      const b = twin[i];
      const tag = a.tagName;
      try {
        if (tag === "INPUT") {
          const type = String(a.type || "").toLowerCase();
          if (type === "checkbox" || type === "radio") {
            if (a.checked) b.setAttribute("checked", "");
            else b.removeAttribute("checked");
          } else if (secret(a)) b.removeAttribute("value"); // frameworks also keep the value in the attribute
          else if (type !== "file") b.setAttribute("value", a.value);
        } else if (tag === "TEXTAREA") b.textContent = secret(a) ? "" : a.value;
        else if (tag === "SELECT") {
          const ao = a.options;
          const bo = b.options;
          for (let k = 0; k < ao.length && k < bo.length; k++) {
            if (ao[k].selected && !secret(a)) bo[k].setAttribute("selected", "");
            else bo[k].removeAttribute("selected");
          }
        } else if (tag === "CANVAS") {
          // A 2D canvas as a picture (a WebGL one without preserveDrawingBuffer comes out empty: left as it is).
          const url = a.width && a.height ? a.toDataURL("image/png") : "";
          if (url.length > 2000) {
            const img = document.createElement("img");
            img.src = url;
            for (const at of a.attributes) if (at.name !== "width" && at.name !== "height") img.setAttribute(at.name, at.value);
            const r = a.getBoundingClientRect();
            img.style.width = r.width + "px";
            img.style.height = r.height + "px";
            b.replaceWith(img);
          }
        } else if (tag === "STYLE") {
          // CSS a script put in with insertRule: an empty <style> whose sheet has rules.
          const rules = a.sheet && a.sheet.cssRules;
          if (rules && rules.length && !a.textContent.trim()) b.textContent = [...rules].map((r) => r.cssText).join("\n");
        }
      } catch (e) {}
    }
    try {
      const adopted = document.adoptedStyleSheets || [];
      if (adopted.length) {
        const s = document.createElement("style");
        s.textContent = adopted.map((sh) => [...sh.cssRules].map((r) => r.cssText).join("\n")).join("\n");
        (copy.querySelector("head") || copy).appendChild(s);
      }
    } catch (e) {}
    // No script runs in the copy (the server's CSP says so too); its own <base> goes: the server sets one.
    for (const s of copy.querySelectorAll("script,base")) s.remove();
    for (const el of copy.querySelectorAll("*"))
      for (const at of [...el.attributes]) if (/^on/i.test(at.name) || at.name === "data-freym-at") el.removeAttribute(at.name);
    for (const at of [...copy.attributes]) if (/^on/i.test(at.name) || at.name === "data-freym-at") copy.removeAttribute(at.name);
    const d = document.doctype;
    const dt = d ? "<!DOCTYPE " + d.name + (d.publicId ? ' PUBLIC "' + d.publicId + '"' : "") + (d.systemId ? (d.publicId ? "" : " SYSTEM") + ' "' + d.systemId + '"' : "") + ">\n" : "";
    return dt + copy.outerHTML;
  };

  addEventListener("message", (e) => {
    if (e.source !== parent) return;
    const d = e.data;
    if (!d || typeof d !== "object" || d.freym !== "state") return;
    const out = { freym: "state", rid: d.rid, href: where(), base: clean(document.baseURI), dirty };
    if (dirty) {
      try {
        const html = snapshot();
        const bytes = new Blob([html]).size;
        if (bytes <= (+d.max || 0)) out.dom = html;
        out.bytes = bytes;
      } catch (err) {}
    }
    post(out);
  });
  post({ freym: "state-on" });
}
