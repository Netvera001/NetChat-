/* NetChat: update what is already on screen instead of rebuilding it.
   Each drawn item keeps the untouched markup it came from. On the next update the old markup is compared with the
   new markup and only the differences are applied, so anything added on screen afterwards (translations,
   transcripts, badges, classes, a playing voice note, a loaded picture) stays where it is. */
const live = new WeakMap(); // markup node -> node on screen

function link(tpl, node) {
  live.set(tpl, node);
  for (let a = tpl.firstChild, b = node.firstChild; a && b; a = a.nextSibling, b = b.nextSibling) link(a, b);
}
// Unchanged markup: point the new copy at the same nodes (the screen may hold extra elements, so match markup to markup).
function relink(oldTpl, newTpl) {
  const node = live.get(oldTpl);
  if (node) live.set(newTpl, node);
  for (let a = oldTpl.firstChild, b = newTpl.firstChild; a && b; a = a.nextSibling, b = b.nextSibling) relink(a, b);
}
export function build(tpl) {
  const node = tpl.cloneNode(true);
  link(tpl, node);
  return node;
}
const kind = (e) => (e.getAttribute("class") || "").split(" ")[0];
const same = (a, b) => a.nodeType === b.nodeType && a.nodeName === b.nodeName
  && (a.nodeType !== 1 || (kind(a) === kind(b) && a.dataset?.messageId === b.dataset?.messageId && a.dataset?.audioIndex === b.dataset?.audioIndex && a.dataset?.url === b.dataset?.url));

function attributes(oldTpl, newTpl, node) {
  for (const { name, value } of newTpl.attributes) {
    const before = oldTpl.getAttribute(name);
    if (before === value) continue;
    if (name === "class") { // keep classes that other features put there
      const next = value.split(/\s+/).filter(Boolean);
      node.classList.remove(...(before || "").split(/\s+/).filter((c) => c && !next.includes(c)));
      node.classList.add(...next);
    } else node.setAttribute(name, value);
  }
  for (const { name } of oldTpl.attributes) if (!newTpl.hasAttribute(name)) node.removeAttribute(name);
}

/** Applies the difference between two versions of the markup to the node on screen. */
export function patch(oldTpl, newTpl, node) {
  if (oldTpl.isEqualNode(newTpl)) return relink(oldTpl, newTpl);
  live.set(newTpl, node);
  if (newTpl.nodeType !== 1) { if (node.nodeValue !== newTpl.nodeValue) node.nodeValue = newTpl.nodeValue; return; }
  attributes(oldTpl, newTpl, node);
  const olds = [...oldTpl.childNodes];
  // Another feature replaced this content (for example a translation): draw this element's new content cleanly.
  const gone = olds.filter((c) => live.get(c)?.parentNode !== node);
  const mapped = new Set(olds.map((c) => live.get(c)));
  if (gone.some((c) => c.nodeType === 3) || (gone.length && [...node.children].some((c) => !mapped.has(c)))) {
    node.replaceChildren(...[...newTpl.childNodes].map(build));
    return;
  }
  const used = new Set();
  const pairs = [...newTpl.childNodes].map((child) => {
    const match = olds.find((o) => !used.has(o) && same(o, child) && live.get(o)?.parentNode === node);
    if (match) used.add(match);
    return [child, match];
  });
  for (const o of olds) if (!used.has(o) && live.get(o)?.parentNode === node) live.get(o).remove();
  let after = null;
  for (const [child, match] of pairs) {
    let el;
    if (match) { el = live.get(match); patch(match, child, el); }
    else { el = build(child); node.insertBefore(el, after ? after.nextSibling : node.firstChild); }
    after = el;
  }
}

const managed = new WeakMap(); // container -> Map(key -> { node, tpl })

/** Shows items [{ key, tpl, replace }] inside container, in order. Children it did not create are left alone,
    except that new items are placed before the first child matching `tail`. Returns true if anything changed. */
export function sync(container, items, { tail = "", created } = {}) {
  const before = managed.get(container) || new Map(), after = new Map();
  let changed = false;
  for (const { key, tpl, replace } of items) {
    let entry = before.get(key);
    if (entry && entry.node.parentNode !== container) entry = null;
    if (entry && entry.tpl.isEqualNode(tpl)) { after.set(key, entry); continue; }
    changed = true;
    if (entry && !replace?.(entry.tpl, tpl)) {
      patch(entry.tpl, tpl, entry.node);
      after.set(key, { node: entry.node, tpl });
    } else {
      const node = build(tpl);
      if (entry) entry.node.replaceWith(node);
      after.set(key, { node, tpl });
    }
    created?.(after.get(key).node, key);
  }
  const keep = new Set([...after.values()].map((e) => e.node));
  for (const { node } of before.values()) if (!keep.has(node) && node.parentNode === container) { node.remove(); changed = true; }
  const nodes = items.map((i) => after.get(i.key).node);
  let ref = [...container.children].find((c) => keep.has(c)) || (tail && container.querySelector(":scope > " + tail)) || null;
  for (const node of nodes) {
    if (node === ref) {
      do ref = ref.nextElementSibling; while (ref && !keep.has(ref) && !(tail && ref.matches(tail)));
    } else { container.insertBefore(node, ref); changed = true; }
  }
  managed.set(container, after);
  return changed;
}
export const forget = (container) => managed.delete(container);
