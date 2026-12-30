// Native context menus (src/menu.rs). A menu is a list of items:
//   {key, label, act?, enabled?, checked?, items?: [...]}  or  {sep: true}
// `act` runs when the item is chosen. `key` names the item for screen checks (pickMenu), so tests don't
// depend on the language.

let invoke = null, pending = null, seq = 0;

export function mountMenus(invokeFn) {
  invoke = invokeFn;
  window.__TAURI__?.event?.listen("menu", e => {
    const f = pending?.get(e.payload);
    pending = null;
    f?.();
  });
}

/** Show `items` at the pointer, or at {x, y} in the window (opened from the keyboard) */
export function popup(items, at) {
  if (!window.__TAURI__) return;   // browser preview: no native menus
  const token = `m${++seq}`, acts = new Map();
  const conv = list => list.filter(Boolean).map(it => {
    if (it.sep) return { sep: true };
    const id = `${token}:${acts.size}`;
    if (it.act) acts.set(id, it.act);
    const out = { id, label: it.label, enabled: it.enabled !== false };
    if (it.checked != null) out.checked = !!it.checked;
    if (it.items) out.items = conv(it.items);
    return out;
  });
  const items_ = conv(items);
  pending = acts;
  invoke("popup_menu", { items: items_, x: at?.x ?? null, y: at?.y ?? null }).catch(() => {});
}

/** Screen checks: run the item at `path` (keys, e.g. ["send", "<id prefix>"]) without showing the menu */
export function pickMenu(items, path) {
  let list = items.filter(Boolean);
  for (let i = 0; i < path.length; i++) {
    const it = list.find(x => !x.sep && (x.key === path[i] || x.key?.startsWith?.(path[i])));
    if (!it || it.enabled === false) return false;
    if (i === path.length - 1) { it.act?.(); return !!it.act; }
    list = (it.items ?? []).filter(Boolean);
  }
  return false;
}
