// GraphCanvas: blueprint grid, links with pins and tags, cards, ghosts, agent stacks, pan & zoom, and editing —
// drag cards, drag a card's ⊕ onto another to link, drag the selected arrow's ends to rewire, right-click menus.
// Hovering a line peeks at what goes in next (EdgePeek / PeekLayer); context going in runs a wave along its line and
// fills the receiving pin (LinkView sweep / FlowMarks).
import { t } from "./i18n.js";
import { ago, esc, shortPath, now, duration as durationText } from "./fmt.js";
import { icon } from "./icons.js";
import { onboardingHTML } from "./setup.js";
import { layout, frameAt, NODE } from "./route.js";
import {
  S, title, session, flow, traceStyle, badgeWidth, sources, targets, isBusy, scope, placeTitle, usualCwd,
  worldRect, agentState, kindLabel, showAgents, agentsWebFetch, peekInfo, arrival, MOTION, reducedMotion,
} from "./store.js";
import { popup } from "./menu.js";
import { moveCard, link as linkCards, rewire, nodeIDAt, clamp, nodeMenu, edgeMenu, ghostMenu, canvasMenu, agentMenu } from "./edits.js";

const MIN_ZOOM = 0.2, MAX_ZOOM = 2.5;
const isMac = navigator.platform.startsWith("Mac");
const AG = { width: 236, badge: 20, row: 22, gap: 4, maxRows: 10, indent: 12 };
const chipX = d => 18 + Math.min(d, 3) * AG.indent;
const SVG = "http://www.w3.org/2000/svg";
const PEEK = { width: 320, delay: 250, reach: 7 };   // card width, hover time before it opens, screen px from a line

export const vp = { zoom: 1, pan: { x: 0, y: 0 }, size: { w: 0, h: 0 }, needsFit: true, saved: new Map() };
let el = {}, routes = new Map(), onChange = () => {};
let drag = null;          // the pointer gesture in progress: pan, card, link (from ⊕) or rewire (an arrow's end)
let drop = null;          // a conversation dragged from the list: {point, title, count}
let menuAt = null;        // world point of the last right-click on empty canvas
/** the line under the pointer (drawn 1px thicker), the pending open, and what the peek card shows: {id, at} (screen) */
const peek = { id: null, timer: 0, at: null, shown: null, byFocus: false };
/** while a card is dragged the 2 s refresh must not move it back */
export const dragging = () => !!drag?.moved;

export function mountCanvas(root, changed) {
  onChange = changed;
  root.innerHTML = `
    <canvas id="grid"></canvas>
    <div id="world">
      <svg class="layer" id="ghost-links"></svg>
      <div id="ghosts"></div>
      <svg class="layer" id="links"></svg>
      <svg class="layer" id="sweeps" aria-hidden="true"></svg>
      <div id="cards"></div>
      <svg class="layer" id="pins"></svg>
      <svg class="layer" id="rings" aria-hidden="true"></svg>
      <div id="tags"></div>
      <div id="agents"></div>
      <div id="drop-card" hidden></div>
      <svg class="layer" id="preview"></svg>
      <div id="handles"></div>
    </div>
    <div id="peek" role="tooltip" hidden></div>
    <div id="link-label" aria-hidden="true" hidden></div>
    <div id="hint" hidden></div>
    <div id="announce" class="sr-only" aria-live="polite"></div>
    <div id="empty" hidden></div>
    <div id="notices" aria-live="polite"></div>
    <div id="inspector" role="complementary" aria-label="${esc(t("인스펙터"))}" hidden></div>
    <div id="zoom">
      <button class="sb" data-side aria-expanded="false" aria-controls="sidebar" aria-label="${esc(t("대화 목록"))}" title="${esc(t("대화 목록 — 창이 좁아서 숨겨졌어요"))}">${icon("sidebarLeft")}</button>
      <span class="div sb"></span>
      <button class="s" data-zoom="-1" aria-label="${esc(t("축소"))}" title="${esc(t("축소 (⌥⌘−) — 스크롤해도 돼요"))}">${icon("minus")}</button>
      <button class="z" data-zoom="reset" title="${esc(t("100%로 (⌥⌘1)"))}"></button>
      <button class="s" data-zoom="1" aria-label="${esc(t("확대"))}" title="${esc(t("확대 (⌥⌘=) — 스크롤해도 돼요"))}">${icon("plus")}</button>
      <span class="div"></span>
      <button class="f" data-zoom="fit" aria-label="${esc(t("노드 전부 보기"))}" title="${esc(t("노드 전부 보기 (⌥⌘0)"))}">${icon("fit")}</button>
    </div>`;
  el = {
    root, grid: root.querySelector("#grid"), world: root.querySelector("#world"),
    ghostLinks: root.querySelector("#ghost-links"), ghosts: root.querySelector("#ghosts"),
    links: root.querySelector("#links"), cards: root.querySelector("#cards"), pins: root.querySelector("#pins"),
    sweeps: root.querySelector("#sweeps"), rings: root.querySelector("#rings"), peek: root.querySelector("#peek"),
    announce: root.querySelector("#announce"),
    tags: root.querySelector("#tags"), agents: root.querySelector("#agents"), empty: root.querySelector("#empty"),
    hint: root.querySelector("#hint"), linkLabel: root.querySelector("#link-label"),
    preview: root.querySelector("#preview"), handles: root.querySelector("#handles"), dropCard: root.querySelector("#drop-card"),
    notices: root.querySelector("#notices"), zoomLabel: root.querySelector("#zoom .z"),
  };
  root.querySelector("#zoom").addEventListener("click", e => {
    const b = e.target.closest("button");
    if (!b) return;
    const z = b.dataset.zoom;
    if (z === "fit") fit();
    else if (z === "reset") setZoom(1);
    else step(Number(z));
  });
  new ResizeObserver(() => {
    const r = root.getBoundingClientRect();
    if (r.width === vp.size.w && r.height === vp.size.h) return;
    // the terminal pane opened, or the window shrank: if every card was on screen, keep it that way
    const keep = vp.size.w > 0 && allInView();
    vp.size = { w: r.width, h: r.height };
    root.classList.toggle("narrow", r.width < 720);
    if (vp.needsFit && S.nodes.length || keep && !allInView()) fit(); else applyView();
  }).observe(root);
  bindPointer(root);
}

// ── viewport ──
function clamped(p, z) {
  if (!vp.size.w) return p;
  const w = worldRect(), m = 100;
  const fitv = (v, lo, hi) => (lo <= hi ? Math.min(Math.max(v, lo), hi) : (lo + hi) / 2);
  return {
    x: Math.round(fitv(p.x, m - (w.x + w.w) * z, vp.size.w - m - w.x * z)),
    y: Math.round(fitv(p.y, m - (w.y + w.h) * z, vp.size.h - m - w.y * z)),
  };
}
export function setZoom(z, at) {
  const nz = Math.min(Math.max(z, MIN_ZOOM), MAX_ZOOM);
  if (nz === vp.zoom) return;
  const c = at ?? { x: vp.size.w / 2, y: vp.size.h / 2 };
  const k = nz / vp.zoom;
  vp.pan = clamped({ x: c.x - (c.x - vp.pan.x) * k, y: c.y - (c.y - vp.pan.y) * k }, nz);
  vp.zoom = nz;
  vp.needsFit = false;
  applyView();
}
export const step = d => setZoom(vp.zoom * (d > 0 ? 1.25 : 1 / 1.25));
/** every card on the current workspace is fully on screen */
export function allInView() {
  if (!S.nodes.length || !vp.size.w) return false;
  return S.nodes.every(n => {
    const f = frameAt(n), x = f.x * vp.zoom + vp.pan.x, y = f.y * vp.zoom + vp.pan.y;
    return x >= -0.5 && y >= -0.5 && x + f.w * vp.zoom <= vp.size.w + 0.5 && y + f.h * vp.zoom <= vp.size.h + 0.5;
  });
}

export function fit() {
  if (!vp.size.w || !vp.size.h) return;
  const fs = [...S.nodes.map(frameAt), ...S.ghosts.map(frameAt)];
  if (!fs.length) { vp.zoom = 1; vp.pan = { x: 0, y: 0 }; applyView(); return; }
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const f of fs) { x0 = Math.min(x0, f.x); y0 = Math.min(y0, f.y); x1 = Math.max(x1, f.x + f.w); y1 = Math.max(y1, f.y + f.h); }
  x0 -= 60; y0 -= 60; x1 += 60; y1 += 60;
  const z = Math.min(1, vp.size.w / (x1 - x0), vp.size.h / (y1 - y0));
  const nz = Math.min(Math.max(z, MIN_ZOOM), MAX_ZOOM);
  vp.zoom = nz;
  vp.pan = clamped({ x: vp.size.w / 2 - (x0 + x1) / 2 * nz, y: vp.size.h / 2 - (y0 + y1) / 2 * nz }, nz);
  vp.needsFit = false;
  applyView();
}
export function spaceChanged(from, to) {
  hidePeek();
  vp.saved.set(from, { zoom: vp.zoom, pan: vp.pan });
  const s = vp.saved.get(to);
  if (s) { vp.zoom = s.zoom; vp.pan = clamped(s.pan, s.zoom); vp.needsFit = false; applyView(); }
  else { vp.needsFit = true; vp.zoom = 1; vp.pan = { x: 0, y: 0 }; if (S.nodes.length) fit(); else applyView(); }
}
/** bring a card on screen if it's outside (sidebar clicks) */
export function revealCard(id) {
  const n = S.hereIndex.get(id);
  if (!n || !vp.size.w) return;
  const f = frameAt(n);
  const sx = f.x * vp.zoom + vp.pan.x, sy = f.y * vp.zoom + vp.pan.y;
  if (sx + f.w * vp.zoom > 0 && sx < vp.size.w && sy + f.h * vp.zoom > 0 && sy < vp.size.h) return;
  vp.pan = clamped({ x: vp.size.w / 2 - n.x * vp.zoom, y: vp.size.h / 2 - n.y * vp.zoom }, vp.zoom);
  applyView();
}
const toWorld = p => ({ x: (p.x - vp.pan.x) / vp.zoom, y: (p.y - vp.pan.y) / vp.zoom });

let lastView = "";
/** line tags and agent badges are 10.5px in the graph: scaled by this they stay ≥ 9px on screen at any zoom
    (rounded up to 0.1, so zooming doesn't redraw every frame) */
export const labelScale = () => Math.max(1, Math.ceil(9 / (10.5 * vp.zoom) * 10) / 10);
let lastScale = 1;

function applyView() {
  const k = labelScale();
  if (k !== lastScale) { lastScale = k; el.world.style.setProperty("--tk", String(k)); redrawSoon(); }   // tags re-pick short/long
  const tf = `translate(${vp.pan.x}px, ${vp.pan.y}px) scale(${vp.zoom})`;
  // moving or zooming the view closes the peek (the pointer is no longer on that line); compared with what was set, since
  // the style reads back normalized
  if (tf !== lastView && lastView && !peek.byFocus) hidePeek();
  lastView = tf;
  el.world.style.transform = tf;
  el.zoomLabel.textContent = `${Math.round(vp.zoom * 100)}%`;
  el.zoomLabel.setAttribute("aria-label", t("배율 %lld%%, 100%%로 되돌리기", Math.round(vp.zoom * 100)));
  drawGrid();
}

function drawGrid() {
  const c = el.grid, dpr = window.devicePixelRatio || 1;
  const W = vp.size.w, H = vp.size.h;
  if (!W || !H) return;
  if (c.width !== Math.round(W * dpr) || c.height !== Math.round(H * dpr)) { c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); }
  const ctx = c.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  const { zoom, pan } = vp, world = worldRect();
  let stepv = 24;
  while (stepv * zoom < 12) stepv *= 2;
  const major = stepv * 5;
  const bx0 = Math.max(0, pan.x + world.x * zoom), by0 = Math.max(0, pan.y + world.y * zoom);
  const bx1 = Math.min(W, pan.x + (world.x + world.w) * zoom), by1 = Math.min(H, pan.y + (world.y + world.h) * zoom);
  if (bx1 <= bx0 || by1 <= by0) return;
  const minor = new Path2D(), heavy = new Path2D();
  for (let gx = Math.ceil((bx0 - pan.x) / zoom / stepv) * stepv; pan.x + gx * zoom < bx1; gx += stepv) {
    const x = Math.round(pan.x + gx * zoom) + 0.5;
    const p = Math.abs(gx % major) < 0.5 ? heavy : minor;
    p.moveTo(x, by0); p.lineTo(x, by1);
  }
  for (let gy = Math.ceil((by0 - pan.y) / zoom / stepv) * stepv; pan.y + gy * zoom < by1; gy += stepv) {
    const y = Math.round(pan.y + gy * zoom) + 0.5;
    const p = Math.abs(gy % major) < 0.5 ? heavy : minor;
    p.moveTo(bx0, y); p.lineTo(bx1, y);
  }
  ctx.lineWidth = 1;
  gridColors ??= (cs => [cs.getPropertyValue("--grid-minor"), cs.getPropertyValue("--grid-major")])(getComputedStyle(document.documentElement));
  ctx.strokeStyle = gridColors[0]; ctx.stroke(minor);
  ctx.strokeStyle = gridColors[1]; ctx.stroke(heavy);
}
let gridColors = null;
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => { gridColors = null; drawGrid(); });

// ── pointer: drag pans (or moves a card, links, rewires), click selects, wheel/pinch zooms ──
const worldAt = (e, root = el.root) => { const r = root.getBoundingClientRect(); return toWorld({ x: e.clientX - r.left, y: e.clientY - r.top }); };
const center = id => { const n = S.hereIndex.get(id); return n ? { x: n.x, y: n.y } : null; };

function bindPointer(root) {
  root.addEventListener("pointerdown", e => {
    hidePeek();
    if (e.button !== 0 || e.ctrlKey && isMac || e.target.closest("#zoom, #inspector, #notices, #hint, .onboarding")) return;
    const base = { x: e.clientX, y: e.clientY, moved: false, id: e.pointerId };
    const end = e.target.closest("[data-end]"), lh = e.target.closest("[data-link]"), card = e.target.closest("[data-node]");
    const l = end && S.links.find(x => x.id === end.dataset.lid);
    if (l) drag = { ...base, kind: "rewire", link: l, end: end.dataset.end, min: 2 };
    else if (lh && S.hereIndex.has(lh.dataset.link)) drag = { ...base, kind: "link", from: lh.dataset.link, min: 1 };
    else if (card && S.hereIndex.has(card.dataset.node)) {
      const n = S.hereIndex.get(card.dataset.node);
      drag = { ...base, kind: "card", nid: n.id, origin: { x: n.x, y: n.y }, min: 3 };
    } else drag = { ...base, kind: "pan", pan: { ...vp.pan }, min: 3 };
    try { root.setPointerCapture(e.pointerId); } catch { /* synthetic events have no active pointer */ }
  });
  root.addEventListener("pointermove", e => {
    const d = drag;
    if (!d) { hover(e); return; }
    if (e.pointerId !== d.id) return;
    const dx = e.clientX - d.x, dy = e.clientY - d.y;
    if (!d.moved && Math.hypot(dx, dy) < d.min) return;
    const first = !d.moved;
    d.moved = true;
    if (d.kind === "pan") {
      if (first) { root.classList.add("panning"); vp.needsFit = false; }
      vp.pan = clamped({ x: d.pan.x + dx, y: d.pan.y + dy }, vp.zoom);
      applyView();
    } else if (d.kind === "card") {
      const n = S.hereIndex.get(d.nid);
      if (!n) return;
      if (first) {
        root.classList.add("dragging");
        if (!isSel("node", d.nid)) { S.selection = { kind: "node", id: d.nid }; onChange("select"); }
      }
      // only this window moves the card while dragging; it is saved once, on release
      d.live = clamp({ x: d.origin.x + dx / vp.zoom, y: d.origin.y + dy / vp.zoom });
      n.x = d.live.x; n.y = d.live.y;
      redrawSoon();
    } else {
      if (first) { root.classList.add("linking"); if (d.kind === "rewire") render(); }
      d.point = worldAt(e);
      const fixed = d.kind === "link" ? d.from : d.end === "tail" ? d.link.dst : d.link.src;
      const target = nodeIDAt(d.point, fixed);
      if (d.kind === "link" && target !== d.target) {
        el.cards.querySelector(".card.targeted")?.classList.remove("targeted");
        if (target) el.cards.querySelector(`[data-node="${CSS.escape(target)}"]`)?.classList.add("targeted");
      }
      d.target = target;
      drawPreview();
    }
  });
  const up = e => {
    const d = drag;
    if (!d || e.pointerId !== d.id) return;
    drag = null;
    root.classList.remove("panning", "dragging", "linking");
    el.preview.innerHTML = "";
    el.linkLabel.hidden = true;
    if (e.type === "pointercancel") {
      if (d.kind === "card" && d.moved) { const n = S.hereIndex.get(d.nid); if (n) { n.x = d.origin.x; n.y = d.origin.y; } }
      if (d.moved && d.kind !== "pan") render();
      return;
    }
    if (!d.moved) return click(document.elementFromPoint(e.clientX, e.clientY), e);
    if (d.kind === "card") { if (d.live) moveCard(d.nid, d.live); return; }
    if (d.kind === "pan") return;
    const p = worldAt(e);
    if (d.kind === "link") {
      const target = nodeIDAt(p, d.from);
      render();
      if (target) linkCards(d.from, target);
    } else {
      const l = d.link, target = nodeIDAt(p, d.end === "tail" ? l.dst : l.src);
      render();
      if (target) rewire(l, d.end === "tail" ? target : l.src, d.end === "head" ? target : l.dst);
    }
  };
  root.addEventListener("contextmenu", e => {
    // text keeps the system menu (copy); everything else on the graph gets ours
    if (e.target.closest("#inspector, input, textarea")) return;
    e.preventDefault();
    if (drag || e.target.closest("#zoom, #notices, #hint, .onboarding, [data-agents], [data-more]")) return;
    const fromKeys = !e.clientX && !e.clientY;
    const r = e.target.getBoundingClientRect?.(), at = fromKeys && r ? { x: r.left + 12, y: r.bottom - 4 } : null;
    const chip = e.target.closest("[data-agent]");
    if (chip) { const items = agentMenu(chip.dataset.agent); if (items) popup(items, at); return; }
    const hit = e.target.closest("[data-node], [data-ghost], [data-edge]");
    let items = null;
    if (hit?.dataset.node) items = nodeMenu(hit.dataset.node);
    else if (hit?.dataset.ghost) { const g = S.ghosts.find(x => x.id === hit.dataset.ghost); if (g) items = ghostMenu(g); }
    else {
      const p = fromKeys ? toWorld({ x: vp.size.w / 2, y: vp.size.h / 2 }) : worldAt(e);
      const lid = hit?.dataset.edge ?? nearestEdge(p, true);
      const l = lid && S.visibleLinks.find(x => x.id === lid);
      if (l) items = edgeMenu(l);
      else if (!hit) { menuAt = p; items = canvasMenu(p); }
    }
    if (items) popup(items, at);
  });
  // focus (Tab) must not scroll the clipped pane: undo the scroll and pan to the card instead
  root.addEventListener("scroll", () => { root.scrollTop = 0; root.scrollLeft = 0; });
  root.addEventListener("focusin", e => {
    const id = e.target.closest?.("[data-node]")?.dataset.node;
    if (id) revealCard(id);
    // a line's tag reached with Tab opens the same peek as hovering the line
    const tag = e.target.closest?.(".tag[data-edge]");
    if (tag && e.target.matches?.(":focus-visible")) {
      const r = el.root.getBoundingClientRect(), b = tag.getBoundingClientRect();
      hidePeek();
      peek.byFocus = true;
      showPeek(tag.dataset.edge, { x: b.left + b.width / 2 - r.left, y: b.top + b.height / 2 - r.top });
    }
  });
  root.addEventListener("focusout", e => { if (peek.byFocus && e.target.closest?.(".tag[data-edge]")) hidePeek(); });
  root.addEventListener("pointerleave", () => { if (!peek.byFocus) hidePeek(); });
  root.addEventListener("keydown", e => {
    if (!peek.byFocus || e.key === "Escape") hidePeek();
    // ⌘↩ / Ctrl+↩ belongs to main.js (open in a terminal)
    if ((e.key === "Enter" || e.key === " ") && !e.metaKey && !e.ctrlKey && e.target.closest?.("#world [tabindex]")) {
      e.preventDefault();
      click(e.target, e);
    }
  });
  root.addEventListener("pointerup", up);
  root.addEventListener("pointercancel", up);
  root.addEventListener("wheel", e => {
    if (e.target.closest("#inspector")) return;
    hidePeek();
    e.preventDefault();
    const r = root.getBoundingClientRect(), p = { x: e.clientX - r.left, y: e.clientY - r.top };
    let dy = -e.deltaY;
    if (e.webkitDirectionInvertedFromDevice) dy = -dy;
    if (!dy) return;
    const f = e.ctrlKey ? Math.exp(Math.max(Math.min(dy, 60), -60) * 0.01)     // pinch (Chromium, WebKitGTK)
      : e.deltaMode === 0 ? Math.exp(Math.max(Math.min(dy, 60), -60) * 0.005)  // trackpad: fine steps
      : Math.pow(1.1, Math.max(Math.min(Math.sign(dy) * 3, 8), -8));           // wheel notches
    setZoom(vp.zoom * f, p);
  }, { passive: false });
  // WebKit (macOS) pinch
  let g0 = null;
  root.addEventListener("gesturestart", e => { e.preventDefault(); g0 = vp.zoom; });
  root.addEventListener("gesturechange", e => {
    e.preventDefault();
    if (g0 == null) return;
    const r = root.getBoundingClientRect();
    setZoom(g0 * e.scale, { x: e.clientX - r.left, y: e.clientY - r.top });
  });
  root.addEventListener("gestureend", e => { e.preventDefault(); g0 = null; });
}

let lastClick = { id: null, at: 0 };

function click(target, e) {
  const hit = target?.closest?.("[data-node],[data-edge],[data-ghost],[data-agent],[data-agents],[data-more]");
  // double-click on a card: continue that conversation in a terminal tab
  const nid = hit?.dataset.node, at = Date.now();
  if (nid && e.type === "pointerup" && lastClick.id === nid && at - lastClick.at < 450) {
    lastClick = { id: null, at: 0 };
    return onChange("open", nid);
  }
  lastClick = { id: nid ?? null, at };
  if (!hit) {
    const best = nearestEdge(worldAt(e));
    S.selection = best ? { kind: "edge", id: best } : null;
    return onChange("select");
  }
  const ds = hit.dataset;
  if (ds.node) S.selection = { kind: "node", id: ds.node };
  else if (ds.edge) S.selection = { kind: "edge", id: ds.edge };
  else if (ds.agent) S.selection = { kind: "agent", id: ds.agent };
  else if (ds.more) S.selection = { kind: "node", id: ds.more };
  else if (ds.ghost) return onChange("reveal", ds.ghost);
  else if (ds.agents) {
    if (ds.expandable === "1") { S.expandedAgents.has(ds.agents) ? S.expandedAgents.delete(ds.agents) : S.expandedAgents.add(ds.agents); }
    else S.selection = { kind: "node", id: ds.agents };
  }
  onChange("select");
}

/** links are thin: the nearest one within 6pt (EdgePeek does the same on the Mac) */
function nearestEdge(p, hereOnly = false) {
  let best = null, bd = 6 / Math.min(vp.zoom, 1);
  for (const [id, route] of routes) {
    if (hereOnly && !S.visibleLinks.some(l => l.id === id)) continue;
    const d = route.distance(p);
    if (d < bd) { bd = d; best = id; }
  }
  return best;
}

// ── peek: hovering a line (EdgePeek) ──
/** the nearest line within 7 screen px, unless the pointer is on a card, a ghost or the panels over the graph */
function hover(e) {
  if (e.pointerType === "touch" || e.buttons) return;
  const t0 = e.target;
  if (t0.closest?.("[data-node], [data-ghost], [data-agent], [data-agents], [data-more], #handles, #inspector, #zoom, #notices, #hint, #empty")) {
    if (!peek.byFocus) hidePeek();
    return;
  }
  const r = el.root.getBoundingClientRect(), q = { x: e.clientX - r.left, y: e.clientY - r.top };
  let best = t0.closest?.(".tag[data-edge]")?.dataset.edge ?? null;
  if (!best) {
    const p = toWorld(q);
    let bd = PEEK.reach;
    for (const [id, route] of routes) {
      const d = route.distance(p) * vp.zoom;
      if (d <= bd) { bd = d; best = id; }
    }
  }
  if (!best) { if (!peek.byFocus) hidePeek(); return; }
  if (peek.byFocus) hidePeek();
  if (peek.id !== best) {
    hidePeek();
    peek.id = best;
    redrawSoon();               // the hovered line gets 1px thicker
  }
  peek.at = q;
  if (peek.shown || peek.timer) return;        // once open it stays where it opened
  peek.timer = setTimeout(() => { peek.timer = 0; if (peek.id === best) showPeek(best, peek.at); }, PEEK.delay);
}

function hidePeek() {
  clearTimeout(peek.timer);
  const had = peek.id;
  Object.assign(peek, { id: null, timer: 0, shown: null, at: null, byFocus: false });
  if (el.peek && !el.peek.hidden) el.peek.hidden = true;
  if (had) redrawSoon();
}

function showPeek(id, at) {
  const l = S.visibleLinks.find(x => x.id === id) ?? S.ghostLinks.find(x => x.id === id);
  const html = l && peekHTML(peekInfo(l));
  if (!html) return;
  // the 2 s refresh calls this again: measure and place only when it opens or its text changed
  const same = peek.shown?.id === id && !el.peek.hidden && el.peek.dataset.html === html;
  peek.shown = { id, at };
  if (same) return;
  el.peek.innerHTML = html;
  el.peek.dataset.html = html;
  el.peek.hidden = false;
  placePeek(l, at);
}

function peekHTML(info) {
  if (!info) return "";
  const q = info.quiet ? " quiet" : "";
  const lines = info.lines.length ? `<ul class="pk-lines${q}">${info.lines.map(x => `<li>${esc(x)}</li>`).join("")}</ul>` : "";
  return `<div class="pk-h"><span class="pk-n">«${esc(info.from)}»</span><span class="pk-to${info.paused ? " off" : ""}" aria-hidden="true">→</span>` +
    `<span class="pk-n">«${esc(info.to)}»</span></div><div class="pk-state${q}">${esc(info.state)}</div>${lines}` +
    `<div class="pk-foot"><span>${esc(info.foot)}</span><span>${esc(t("클릭하면 자세히"))}</span></div>`;
}

/** of six spots around the pointer, the one that covers the fewest cards (this line's two ten times over), never the pointer */
function placePeek(l, p) {
  const w = PEEK.width, h = el.peek.offsetHeight || 150, g = 16, m = 8, W = vp.size.w, H = vp.size.h;
  const fit = (x, y) => ({ x: Math.min(Math.max(m, x), Math.max(m, W - w - m)), y: Math.min(Math.max(m, y), Math.max(m, H - h - m)) });
  const spots = [fit(p.x + g, p.y + g), fit(p.x + g, p.y - h - g), fit(p.x - w - g, p.y + g),
                 fit(p.x - w - g, p.y - h - g), fit(p.x - w / 2, p.y + g), fit(p.x - w / 2, p.y - h - g)];
  const cards = S.nodes.map(n => {
    const f = frameAt(n);
    return { x: f.x * vp.zoom + vp.pan.x - 6, y: f.y * vp.zoom + vp.pan.y - 6, w: f.w * vp.zoom + 12, h: f.h * vp.zoom + 12,
             k: n.id === l.src || n.id === l.dst ? 10 : 1 };
  });
  const cost = s => {
    let c = 0;
    for (const r of cards) {
      const ix = Math.min(s.x + w, r.x + r.w) - Math.max(s.x, r.x), iy = Math.min(s.y + h, r.y + r.h) - Math.max(s.y, r.y);
      if (ix > 0 && iy > 0) c += ix * iy * r.k;
    }
    if (p.x >= s.x - 6 && p.x <= s.x + w + 6 && p.y >= s.y - 6 && p.y <= s.y + h + 6) c += 1e9;
    return c;
  };
  const best = spots.reduce((a, b) => (cost(b) < cost(a) ? b : a));
  el.peek.style.left = `${Math.round(best.x)}px`;
  el.peek.style.top = `${Math.round(best.y)}px`;
}

/** screen checks: the peek's text, or null when closed */
export const peekText = () => (el.peek && !el.peek.hidden ? el.peek.innerText : null);
let lastHover = null;
/** screen checks: hover a point on a line, as the pointer would */
export function hoverLine(id) {
  const r = routes.get(id);
  if (!r) return false;
  const [a, b] = r.segments.reduce((x, y) => (Math.hypot(y[1].x - y[0].x, y[1].y - y[0].y) > Math.hypot(x[1].x - x[0].x, x[1].y - x[0].y) ? y : x));
  // a third of the way along its longest run: on the line itself, clear of the tag in the middle
  const w = { x: a.x + (b.x - a.x) * 0.3, y: a.y + (b.y - a.y) * 0.3 }, box = el.root.getBoundingClientRect();
  // off screen (the terminal pane took the room): bring it into view first, as the user would
  if (w.x * vp.zoom + vp.pan.x < 20 || w.x * vp.zoom + vp.pan.x > vp.size.w - 20 || w.y * vp.zoom + vp.pan.y < 20 || w.y * vp.zoom + vp.pan.y > vp.size.h - 20) {
    vp.pan = clamped({ x: vp.size.w / 2 - w.x * vp.zoom, y: vp.size.h / 2 - w.y * vp.zoom }, vp.zoom);
    vp.needsFit = false;
    applyView();
  }
  const cx = box.left + w.x * vp.zoom + vp.pan.x, cy = box.top + w.y * vp.zoom + vp.pan.y;
  const target = document.elementFromPoint(cx, cy) ?? el.root;
  lastHover = `${Math.round(cx)},${Math.round(cy)} ${target.id || target.className?.baseVal || target.className || target.tagName}`;
  target.dispatchEvent(new PointerEvent("pointermove", { clientX: cx, clientY: cy, bubbles: true, pointerType: "mouse" }));
  return true;
}

// ── context going in: the wave along the line, then the receiving pin fills (LinkView sweep, FlowMarks) ──
/** [{id}] of links that just got context: a bright stretch runs from the sending pin to the receiving one, then a ring
 *  opens around the receiving pin as it fills. Reduced motion: no wave, the pin fills with a fading ring. */
export function playArrivals(list) {
  const rm = reducedMotion(), sweep = MOTION.sweep * 1000;
  for (const { id } of list) {
    const r = routes.get(id);
    if (!r) continue;
    if (!rm) {
      const p = document.createElementNS(SVG, "path");
      p.setAttribute("d", r.d);
      p.setAttribute("class", "sweep");
      el.sweeps.append(p);
      const len = p.getTotalLength(), seg = 0.22 * len;
      p.style.strokeDasharray = `${seg} ${len + seg}`;
      p.style.strokeDashoffset = `${seg}`;
      const a = p.animate([{ strokeDashoffset: seg }, { strokeDashoffset: seg - len }],
                          { duration: sweep, easing: "cubic-bezier(0.45, 0, 0.55, 1)", fill: "forwards" });
      a.finished.then(() => p.remove(), () => p.remove());
    }
    setTimeout(() => ring(id), rm ? 0 : sweep);
  }
}

function ring(id) {
  const r = routes.get(id);           // where the line is now (a card may have moved meanwhile)
  if (!r) return;
  const rm = reducedMotion(), e = r.end, g = document.createElementNS(SVG, "g");
  g.innerHTML = `<rect class="ring" x="${e.x - 6}" y="${e.y - 6}" width="12" height="12" rx="3" vector-effect="non-scaling-stroke"/>` +
    `<g class="pulse">${pin(e, true, "var(--flow)")}</g>`;
  el.rings.append(g);
  const [rg, pulse] = g.children, life = 900 * MOTION.slow;
  const a = rg.animate(rm ? [{ opacity: 0.85 }, { opacity: 0 }] : [{ opacity: 0.85, transform: "scale(1)" }, { opacity: 0, transform: "scale(4.33)" }],
                       { duration: life, easing: "cubic-bezier(0.5, 1, 0.89, 1)", fill: "forwards" });
  if (!rm) pulse.animate([{ transform: "scale(1)" }, { transform: "scale(1.35)" }, { transform: "scale(1)" }], { duration: 250 * MOTION.slow, easing: "ease-in-out" });
  a.finished.then(() => g.remove(), () => g.remove());
}

/** a screen reader hears it once (the live region only speaks when its text changes) */
export function announce(text) {
  el.announce.textContent = "";
  requestAnimationFrame(() => { el.announce.textContent = text; });
}
/** screen checks: what is moving right now */
export const motionDump = () => ({ sweeps: el.sweeps?.childElementCount ?? 0, rings: el.rings?.childElementCount ?? 0, announce: el.announce?.textContent ?? "",
                                   hovered: peek.id, hoverAt: lastHover });

let soon = 0;
function redrawSoon() {
  if (soon) return;
  soon = requestAnimationFrame(() => { soon = 0; render(); fitTexts(); });
}

/** where the line from `from`'s centre to `to`'s centre crosses to's card edge (Arrow.edgePoint) */
function edgePoint(from, to, gap = 0) {
  const dx = to.x - from.x, dy = to.y - from.y;
  const hw = NODE.w / 2 + gap, hh = NODE.h / 2 + gap;
  const k = Math.min(Math.abs(dx) > 0.001 ? hw / Math.abs(dx) : Infinity, Math.abs(dy) > 0.001 ? hh / Math.abs(dy) : Infinity);
  if (!Number.isFinite(k) || k >= 1) return to;
  return { x: to.x - dx * k, y: to.y - dy * k };
}

/** the dashed arrow while linking or rewiring (PreviewArrow: the receiving end is an empty pin) */
function drawPreview() {
  const d = drag;
  if (!d?.point) return;
  let a, b, snapA, snapB;
  const tc = d.target ? center(d.target) : null;
  if (d.kind === "link") {
    a = center(d.from); b = tc ?? d.point; snapA = true; snapB = !!tc;
  } else {
    const moving = tc ?? d.point;
    a = d.end === "tail" ? moving : center(d.link.src);
    b = d.end === "head" ? moving : center(d.link.dst);
    snapA = d.end === "head" || !!tc; snapB = d.end === "tail" || !!tc;
    const h = el.handles.querySelector(`[data-end="${d.end}"]`);
    if (h) { h.style.left = `${d.point.x}px`; h.style.top = `${d.point.y}px`; }
  }
  if (!a || !b) return;
  const start = snapA ? edgePoint(b, a, 2) : a, tip = snapB ? edgePoint(a, b, 0) : b;
  el.preview.innerHTML = `<path d="M${start.x} ${start.y}L${tip.x} ${tip.y}" fill="none" stroke="var(--accent)" stroke-width="2" stroke-linecap="round" stroke-dasharray="4 4"/>` +
    pin(tip, false, "var(--accent)");
  linkLabel(d);
}

/** while linking, say which way context will go (the 6.5px pin alone doesn't), next to the pointer, at screen size */
function linkLabel(d) {
  const to = d.target;
  const src = d.kind === "link" ? d.from : d.end === "tail" ? to : d.link.src;
  const dst = d.kind === "link" ? to : d.end === "head" ? to : d.link.dst;
  const text = to ? t("«%@» 의 맥락이 «%@» 에 들어가요", title(src), title(dst))
    : d.kind === "link" ? t("다른 카드에 놓으면 이어져요") : t("다른 카드에 놓으면 화살표가 옮겨가요");
  const L = el.linkLabel;
  if (L.textContent !== text) L.textContent = text;
  L.classList.toggle("on", !!to);
  L.hidden = false;
  const sx = d.point.x * vp.zoom + vp.pan.x, sy = d.point.y * vp.zoom + vp.pan.y;
  const w = L.offsetWidth, h = L.offsetHeight;
  L.style.left = `${Math.max(8, Math.min(sx + 14, vp.size.w - w - 8))}px`;
  L.style.top = `${Math.max(8, Math.min(sy + 18, vp.size.h - h - 8))}px`;
}

/** a conversation dragged from the list: over the graph, a card shows where it lands. Returns that world point. */
export function dropAt(cx, cy, label, count) {
  const r = el.root.getBoundingClientRect();
  const over = cx >= r.left && cx < r.right && cy >= r.top && cy < r.bottom && !document.elementFromPoint(cx, cy)?.closest("#inspector");
  const p = over ? toWorld({ x: cx - r.left, y: cy - r.top }) : null;
  drop = p ? { point: p, label, count } : null;
  const c = el.dropCard;
  c.hidden = !p;
  if (p) {
    const f = frameAt(p);
    c.style.left = `${f.x}px`; c.style.top = `${f.y}px`;
    c.innerHTML = `<div class="t">${esc(label)}</div><div class="s">${esc(count > 1 ? t("대화 %lld개 — 놓으면 추가", count) : t("놓으면 여기에 추가"))}</div>`;
  }
  if (!el.empty.hidden) setHTML(el.empty, onboardingHTML(!!p));
  return p;
}
export function dropEnd() {
  drop = null;
  el.dropCard.hidden = true;
  if (!el.empty.hidden) setHTML(el.empty, onboardingHTML(false));
}
/** the world point of the last right-click (EmptyCanvasMenu adds there) */
export const menuPoint = () => menuAt ?? toWorld({ x: vp.size.w / 2, y: vp.size.h / 2 });

// ── drawing ──
const isSel = (kind, id) => S.selection?.kind === kind && S.selection.id === id;

const FOCUSABLE = ["node", "edge", "ghost", "agent", "agents"];

export function render() {
  const at = now();
  // keep keyboard focus on the same item across the redraw
  const fe = document.activeElement?.closest?.("#world [tabindex]");
  const keep = fe && FOCUSABLE.map(k => [k, fe.dataset[k]]).find(([, v]) => v);
  // the arrow being rewired is drawn as the dashed preview instead
  const hidden = drag?.kind === "rewire" && drag.moved ? drag.link.id : null;
  const shown = hidden ? S.visibleLinks.filter(l => l.id !== hidden) : S.visibleLinks;
  const all = [...shown, ...S.ghostLinks];
  const pos = id => {
    const n = S.hereIndex.get(id);
    if (n) return { x: n.x, y: n.y };
    const g = S.ghosts.find(g => g.id === id);
    return g ? { x: g.x, y: g.y } : null;
  };
  routes = layout(all, pos, [...S.nodes.map(n => n.id), ...S.ghosts.map(g => g.id)]);
  const flows = new Map(all.map(l => [l.id, flow(l)]));

  el.ghostLinks.innerHTML = S.ghostLinks.map(l => linkSVG(l, flows.get(l.id), true)).join("");
  el.links.innerHTML = shown.map(l => linkSVG(l, flows.get(l.id), false)).join("");
  el.ghosts.innerHTML = S.ghosts.map(g => {
    const f = frameAt(g);
    return `<div class="ghost" data-ghost="${esc(g.id)}" tabindex="0" role="button" style="left:${f.x}px;top:${f.y}px"
      title="${esc(t("«%@» 공간에 있는 대화예요. 누르면 그 공간으로 가요 (우클릭: 이 공간에도 놓기)", g.space))}">
      <div class="t">${esc(title(g.id))}</div><div class="s">${icon("arrowUpRight")}«${esc(g.space)}»</div></div>`;
  }).join("");
  const usual = usualCwd(S.nodes.map(n => n.cwd ?? session(n.id)?.cwd));
  el.cards.innerHTML = S.nodes.map(n => cardHTML(n, usual, flows, at)).join("");
  let pins = "", tags = "";
  for (const l of all) {
    const r = routes.get(l.id), f = flows.get(l.id);
    if (!r || !f) continue;
    const ghost = !S.hereIndex.has(l.src) || !S.hereIndex.has(l.dst);
    const st = traceStyle(f);
    const op = ghost ? ' opacity="0.6"' : "";
    // context that just went in: the receiving pin stays empty until the wave reaches it, then glows yellow for a moment
    const a = arrival(l.id, at), waiting = a && !reducedMotion() && at - a.at < MOTION.sweep;
    pins += `<g${op}>${pin(r.start, true, st.color)}${pin(r.end, a ? !waiting : f.done, a ? "var(--flow)" : st.color)}</g>`;
    if (!f.done) {
      const lab = r.label, full = f.short(at);
      const text = badgeWidth(full) * 1.05 * labelScale() <= lab.room - 24 ? full : f.tiny(at);
      // no title tooltip: hovering the line (or focusing this tag) opens the peek, which says more
      const help = ghost ? "" : `${t("«%@» → «%@»: 맥락이 화살표 방향으로 들어가요", title(l.src), title(l.dst))}. ${f.stageText(at)}`;
      tags += `<div class="tag ${f.tagClass}" data-edge="${esc(l.id)}"${ghost ? "" : ' tabindex="0" role="button"'} style="left:${lab.at.x}px;top:${lab.at.y}px;` +
        `border-color:color-mix(in srgb, currentColor 35%, transparent)${ghost ? ";opacity:0.6;pointer-events:none" : ""}"` +
        `${ghost ? "" : ` aria-label="${esc(help)}" aria-describedby="peek"`}>${esc(text)}</div>`;
    }
  }
  el.pins.innerHTML = pins;
  el.tags.innerHTML = tags;
  el.agents.innerHTML = showAgents() ? S.nodes.map(n => agentStackHTML(n, at)).join("") : "";
  el.handles.innerHTML = handlesHTML();
  // an open peek follows the data (a summary landing, context going in); a line that went away closes it
  if (peek.shown) {
    if (routes.has(peek.shown.id)) showPeek(peek.shown.id, peek.shown.at); else hidePeek();
  }

  el.empty.hidden = S.nodes.length > 0 || S.ghosts.length > 0;
  // written only when it changes, so a focused button keeps its focus through the 2 s refresh
  if (!el.empty.hidden) setHTML(el.empty, onboardingHTML(!!drop));
  // until the first link: ⊕ stays on every card, and a tip at the bottom says what to do next (× hides it for good)
  const first = S.nodes.length > 0 && !S.links.length;
  el.root.classList.toggle("nolinks", first);
  const tip = first && S.settings.link_hint !== "off" ? hintHTML() : "";
  el.hint.hidden = !tip;
  if (tip) setHTML(el.hint, tip);
  if (vp.needsFit && S.nodes.length && vp.size.w) fit(); else applyView();
  if (keep) {
    const attr = keep[0] === "agents" ? "data-agents" : `data-${keep[0]}`;
    [...el.world.querySelectorAll(`[${attr}][tabindex]`)].find(x => x.getAttribute(attr) === keep[1])?.focus({ preventScroll: true });
  }
}

function hintHTML() {
  const text = S.nodes.length < 2
    ? t("대화를 하나 더 놓아 보세요 — 왼쪽 목록에서 끌어 오거나 새 대화(%@)로 시작해요", isMac ? "⌘T" : "Ctrl+T")
    : t("카드의 ⊕ 를 다른 카드로 끌어 이어 보세요 — 그 카드에 보내는 메시지에 처음 카드의 맥락이 같이 들어가요");
  const x = t("이 안내 숨기기");
  return `<div class="hint-bar"><span>${esc(text)}</span><button type="button" class="x" data-act="hint-off" aria-label="${esc(x)}" title="${esc(x)}">${icon("close")}</button></div>`;
}

/** the selected arrow's two ends: drag one onto another card to change who sends or receives (EndpointHandle) */
function handlesHTML() {
  const sel = S.selection;
  if (sel?.kind !== "edge") return "";
  const l = S.visibleLinks.find(x => x.id === sel.id), r = l && routes.get(l.id);
  if (!r) return "";
  const moving = drag?.kind === "rewire" && drag.moved && drag.link.id === l.id ? drag : null;
  const h = (end, p) => {
    const at = moving?.end === end ? moving.point : p;
    return `<div class="end ${end}" data-end="${end}" data-lid="${esc(l.id)}" style="left:${at.x}px;top:${at.y}px"
      title="${esc(end === "tail" ? t("꼬리(보내는 쪽): 다른 노드로 끌어 붙이기") : t("머리(받는 쪽): 다른 노드로 끌어 붙이기"))}"
      aria-label="${esc(end === "tail" ? t("화살표 꼬리") : t("화살표 머리"))}"><span></span></div>`;
  };
  return h("tail", r.start) + h("head", r.end);
}

function linkSVG(l, f, ghost) {
  const r = routes.get(l.id);
  if (!r) return "";
  const st = traceStyle(f), sel = isSel("edge", l.id);
  const tag = f && !f.done ? r.label.at : null;
  const dash = st.dash ? ` stroke-dasharray="${st.dash}"` : "";
  const op = ghost ? ` opacity="${sel ? 0.85 : 0.5}"` : "";
  return `<g${op}>` +
    (sel ? `<path d="${r.d}" fill="none" stroke="var(--title-16)" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/>` : "") +
    `<path class="${st.moving ? "moving" : ""}" d="${r.d}" fill="none" stroke="${st.color}" stroke-width="${st.width + (peek.id === l.id ? 1 : 0)}" stroke-linejoin="round"${dash}/>` +
    `<path d="${r.chevronD(tag, 40)}" fill="none" stroke="${st.color}" stroke-width="1.5" stroke-linecap="square" stroke-linejoin="miter"/>` +
    `</g>`;
}

function pin(p, filled, color) {
  return `<rect x="${p.x - 6}" y="${p.y - 6}" width="12" height="12" rx="2.5" fill="var(--basin)"/>` +
    (filled ? `<rect x="${p.x - 4}" y="${p.y - 4}" width="8" height="8" rx="1.5" fill="${color}"/>`
            : `<rect x="${p.x - 3.25}" y="${p.y - 3.25}" width="6.5" height="6.5" rx="1" fill="var(--basin)" stroke="${color}" stroke-width="1.5"/>`);
}

function cardHTML(n, usual, flows, at) {
  const s = session(n.id);
  const cwd = n.cwd ?? s?.cwd;
  const folder = cwd != null && cwd !== usual ? shortPath(cwd) : null;
  const live = s?.live_status ?? null, working = live === "busy", busy = isBusy(n.id);
  const sends = targets(n.id).length > 0;
  const incoming = sources(n.id).map(src => ({ title: title(src), flow: flows.get(`${src}>${n.id}`) ?? flow({ src, dst: n.id, id: `${src}>${n.id}` }) }))
    .filter(i => i.flow);
  const shows = incoming.some(i => !i.flow.done);
  const sel = isSel("node", n.id);
  const parts = [];
  if (working) parts.push(`<span class="c-flow">▶ ${esc(t("작업 중"))}</span>`);
  parts.push(esc(ago(s?.mtime)));
  let summary = null, compactSummary = null;
  if (sends) {
    const v = n.version;
    if (busy) summary = `<span class="c-flow">${esc(v > 0 ? t("v%lld 갱신 중", v) : t("요약 중"))}</span>`;
    else if (n.summaryError != null) summary = `<span class="c-fail">${esc(v > 0 ? t("v%lld 갱신 실패", v) : t("요약 실패"))}</span>`;
    else if (n.jobPending) summary = esc(v > 0 ? t("v%lld · 갱신 대기", v) : t("요약 대기"));
    else if (v > 0) { summary = esc(t("요약 v%lld", v)); compactSummary = `v${v}`; }
    else summary = esc(t("요약 전"));
  }
  const meta = c => [...parts, ...(summary ? [c && compactSummary ? compactSummary : summary] : []), ...(folder ? [esc(folder)] : [])].join(" · ");
  const sc = scope(n.id);
  let glyphs = "";
  if (sc) {
    const names = sc.map(placeTitle);
    glyphs += `<span class="${names.length ? "" : "fail"}" title="${esc(names.length ? t("작업 폴더: ") + names.join(", ") : t("작업 폴더를 고르지 않았어요"))}" aria-label="${esc(t("작업 폴더 지정됨"))}">${icon("folder")}</span>`;
  }
  if (live != null) glyphs += `<span title="${esc(t("다른 터미널에서 열려 있음"))}">${icon("terminal")}</span>`;
  let inc = "";
  if (shows) {
    const pending = incoming.filter(i => !i.flow.done);
    const worst = pending.reduce((a, b) => (b.flow.urgency > a.flow.urgency ? b : a)).flow;
    const total = incoming.length;
    const head = total > 1 ? t("%lld/%lld 받음 · ", total - pending.length, total) : "";
    const help = incoming.map(i => t("«%@» → 이 대화: ", i.title) + i.flow.stageText(at) +
      (i.flow.done ? "" : i.flow.lag != null ? t(" (%@ 뒤처짐)", durationText(i.flow.lag)) : t(" (아직 안 받음)"))).join("\n");
    inc = `<div class="incoming ${worst.labelClass}" title="${esc(help)}" data-full="${esc(head + worst.stageText(at, true))}" data-tiny="${esc(head + worst.tiny(at))}">` +
      `${icon("arrowLeft")}<span>${esc(head + worst.stageText(at, true))}</span></div>`;
  }
  const targeted = drag?.kind === "link" && drag.target === n.id;
  const cls = ["card", working ? "working" : "", sel ? "selected" : "", shows ? "has-in" : "", targeted ? "targeted" : ""].filter(Boolean).join(" ");
  const f = frameAt(n);
  return `<div class="${cls}" data-node="${esc(n.id)}" tabindex="0" role="button" aria-pressed="${sel}" style="left:${f.x}px;top:${f.y}px">
    <div class="title">${esc(title(n.id))}</div>
    <div class="meta-row"><span class="meta" data-full="${esc(meta(false))}" data-compact="${esc(meta(true))}">${meta(false)}</span><span class="glyphs">${glyphs}</span></div>
    ${inc}<span class="lh" data-link="${esc(n.id)}" aria-hidden="true" title="${esc(t("다른 대화로 끌어서 연결"))}">${icon("plus")}</span></div>`;
}


/** after layout: cut "요약 v2" to "v2" and long incoming text to the short form when they don't fit (ViewThatFits) */
export function fitTexts() {
  const metas = [...el.cards.querySelectorAll(".meta")].filter(m => m.dataset.compact !== m.dataset.full && m.scrollWidth > m.clientWidth + 0.5);
  const incs = [...el.cards.querySelectorAll(".incoming")].filter(i => { const sp = i.firstElementChild.nextElementSibling; return sp.scrollWidth > sp.clientWidth + 0.5; });
  for (const m of metas) m.innerHTML = m.dataset.compact;
  for (const i of incs) i.firstElementChild.nextElementSibling.textContent = i.dataset.tiny;
}

// ── agents under a card ──
function ordered(xs) {
  const ids = new Set(xs.map(a => a.id)), kids = new Map(), roots = [];
  for (const a of xs) {
    if (a.parentAgent && a.parentAgent !== a.id && ids.has(a.parentAgent)) {
      if (!kids.has(a.parentAgent)) kids.set(a.parentAgent, []);
      kids.get(a.parentAgent).push(a);
    } else roots.push(a);
  }
  const out = [], seen = new Set();
  const walk = (a, d) => {
    if (seen.has(a.id)) return;
    seen.add(a.id);
    out.push([a, d]);
    for (const k of kids.get(a.id) ?? []) walk(k, d + 1);
  };
  for (const r of roots.slice().reverse()) walk(r, 0);
  for (const a of xs) if (!seen.has(a.id)) walk(a, 0);
  return out;
}
export { ordered as orderedAgents };

function agentStackHTML(n, at) {
  const list = S.agents.get(n.id);
  if (!list?.length) return "";
  const shown = agentsWebFetch() ? list : list.filter(a => a.kind !== "web-fetch");
  const hiddenWeb = list.length - shown.length;
  const running = new Set(shown.filter(a => agentState(a, at) === "running").map(a => a.id));
  const expanded = S.expandedAgents.has(n.id);
  const tree = ordered(shown);
  let rows;
  if (!expanded) rows = tree.filter(([a]) => running.has(a.id)).map(([a, d]) => ({ a, d }));
  else if (tree.length <= AG.maxRows) rows = tree.map(([a, d]) => ({ a, d }));
  else rows = [...tree.slice(0, AG.maxRows).map(([a, d]) => ({ a, d })), { more: tree.length - AG.maxRows }];
  const height = AG.badge + rows.length * (AG.gap + AG.row);
  const f = frameAt(n);
  const expandable = shown.length > running.size || (expanded && shown.length > 0);
  const parts = [];
  if (shown.length > 0) parts.push(esc(t("에이전트 %lld", shown.length)));
  if (running.size > 0) parts.push(`<span class="c-flow">${esc(t("실행 중 %lld", running.size))}</span>`);
  if (hiddenWeb > 0) parts.push(`web ${hiddenWeb}`);
  const help = expandable ? (expanded ? t("에이전트 목록 접기") : t("이 대화가 부른 에이전트 펼치기"))
    : t("web-fetch 에이전트는 개수만 보여요 (설정 → Claude Code 에서 목록에 넣을 수 있어요)");
  let rail = "";
  if (rows.length) {
    let y = AG.badge, last = y, d = "";
    for (const r of rows) {
      const mid = y + AG.gap + AG.row / 2;
      d += `M9 ${mid}H${chipX(r.d ?? 0) - 2}`;
      last = mid;
      y += AG.gap + AG.row;
    }
    d += `M9 ${AG.badge}V${last}`;
    rail = `<svg class="rail" width="${AG.width}" height="${height}"><path d="${d}" fill="none" stroke="var(--ring-hover)" stroke-dasharray="2 2"/></svg>`;
  }
  const chips = rows.map(r => {
    if (r.more != null) {
      return `<button class="chip-more" data-more="${esc(n.id)}" style="margin-left:${chipX(0)}px">${esc(t("…외 %lld개 — 인스펙터에서 보기", r.more))}</button>`;
    }
    const a = r.a, st = agentState(a, at), sel = isSel("agent", a.id);
    const tip = [a.description, [stateText(st), kindLabel(a), ...(a.model ? [a.model] : [])].join(" · ")].join("\n");
    return `<div class="chip ${st} ${sel ? "selected" : ""}" data-agent="${esc(a.id)}" tabindex="0" role="button" aria-pressed="${sel}" title="${esc(tip)}"
      style="margin-left:${chipX(r.d)}px;width:${AG.width - chipX(r.d)}px">
      <span class="agent-dot ${st}" aria-label="${esc(stateText(st))}"></span><span class="d">${esc(a.description)}</span><span class="k">${esc(kindLabel(a))}</span></div>`;
  }).join("");
  return `<div class="agents" style="left:${f.x + 10}px;top:${f.y + f.h + 6}px;height:${height}px">${rail}
    <div class="badge" data-agents="${esc(n.id)}" data-expandable="${expandable ? 1 : 0}" tabindex="0" role="button"${expandable ? ` aria-expanded="${expanded}"` : ""} title="${esc(help)}" aria-label="${esc(t("이 대화가 부른 에이전트"))}">
      ${expandable ? icon(expanded ? "chevronDown" : "chevronRight") : ""}${parts.join(" · ")}</div>${chips}</div>`;
}

export const stateText = s => (s === "running" ? t("실행 중") : s === "stopped" ? t("멈춤") : t("끝남"));

/** text, or { text, act, label, disabled } for a notice with a button (handled by setup.act) */
/** a notice is text, or {text, act, label, disabled} with a button, or {text, acts: [{act, label, primary, disabled}]};
 *  info: true marks news rather than a problem */
export function setNotices(list) {
  const btn = b => `<button type="button" class="btn${b.primary ? " primary" : ""}" data-act="${esc(b.act)}"${b.disabled ? " disabled" : ""}>${esc(b.label)}</button>`;
  setHTML(el.notices, list.map(m => typeof m === "string" ? `<div class="notice">${esc(m)}</div>`
    : `<div class="notice${m.info ? " info" : ""}"><span class="txt">${esc(m.text)}</span>${(m.acts ?? (m.act ? [m] : [])).map(btn).join("")}</div>`).join(""));
}

function setHTML(node, html) {
  if (node.dataset.html === html) return;
  node.dataset.html = html;
  node.innerHTML = html;
}

export { NODE };
