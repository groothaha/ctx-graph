// GraphCanvas (read-only): blueprint grid, links with pins and tags, cards, ghosts, agent stacks, pan & zoom.
import { t } from "./i18n.js";
import { ago, esc, shortPath, now, duration as durationText } from "./fmt.js";
import { icon } from "./icons.js";
import { onboardingHTML } from "./setup.js";
import { layout, frameAt, NODE } from "./route.js";
import {
  S, title, session, flow, traceStyle, badgeWidth, sources, targets, isBusy, scope, placeTitle, usualCwd,
  worldRect, agentState, kindLabel, showAgents, agentsWebFetch,
} from "./store.js";

const MIN_ZOOM = 0.2, MAX_ZOOM = 2.5;
const AG = { width: 236, badge: 20, row: 22, gap: 4, maxRows: 10, indent: 12 };
const chipX = d => 18 + Math.min(d, 3) * AG.indent;

export const vp = { zoom: 1, pan: { x: 0, y: 0 }, size: { w: 0, h: 0 }, needsFit: true, saved: new Map() };
let el = {}, routes = new Map(), onChange = () => {};

export function mountCanvas(root, changed) {
  onChange = changed;
  root.innerHTML = `
    <canvas id="grid"></canvas>
    <div id="world">
      <svg class="layer" id="ghost-links"></svg>
      <div id="ghosts"></div>
      <svg class="layer" id="links"></svg>
      <div id="cards"></div>
      <svg class="layer" id="pins"></svg>
      <div id="tags"></div>
      <div id="agents"></div>
    </div>
    <div id="empty" hidden></div>
    <div id="notices" aria-live="polite"></div>
    <div id="inspector" role="complementary" aria-label="${esc(t("인스펙터"))}" hidden></div>
    <div id="zoom">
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
    tags: root.querySelector("#tags"), agents: root.querySelector("#agents"), empty: root.querySelector("#empty"),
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
    vp.size = { w: r.width, h: r.height };
    if (vp.needsFit && S.nodes.length) fit(); else applyView();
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

function applyView() {
  el.world.style.transform = `translate(${vp.pan.x}px, ${vp.pan.y}px) scale(${vp.zoom})`;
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

// ── pointer: drag pans, click selects, wheel/pinch zooms ──
function bindPointer(root) {
  let down = null;
  root.addEventListener("pointerdown", e => {
    if (e.button !== 0 || e.target.closest("#zoom, #inspector, #notices, .onboarding")) return;
    down = { x: e.clientX, y: e.clientY, pan: { ...vp.pan }, moved: false, id: e.pointerId };
    try { root.setPointerCapture(e.pointerId); } catch { /* synthetic events have no active pointer */ }
  });
  root.addEventListener("pointermove", e => {
    if (!down || e.pointerId !== down.id) return;
    const dx = e.clientX - down.x, dy = e.clientY - down.y;
    if (!down.moved && Math.hypot(dx, dy) < 3) return;
    if (!down.moved) { down.moved = true; root.classList.add("panning"); vp.needsFit = false; }
    vp.pan = clamped({ x: down.pan.x + dx, y: down.pan.y + dy }, vp.zoom);
    applyView();
  });
  const up = e => {
    if (!down || e.pointerId !== down.id) return;
    const d = down;
    down = null;
    root.classList.remove("panning");
    if (d.moved || e.type === "pointercancel") return;
    click(document.elementFromPoint(e.clientX, e.clientY), e);
  };
  // focus (Tab) must not scroll the clipped pane: undo the scroll and pan to the card instead
  root.addEventListener("scroll", () => { root.scrollTop = 0; root.scrollLeft = 0; });
  root.addEventListener("focusin", e => {
    const id = e.target.closest?.("[data-node]")?.dataset.node;
    if (id) revealCard(id);
  });
  root.addEventListener("keydown", e => {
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
    // links are thin: take the nearest one within 6pt (EdgePeek does the same on the Mac)
    const r = el.root.getBoundingClientRect();
    const p = toWorld({ x: e.clientX - r.left, y: e.clientY - r.top });
    let best = null, bd = 6 / Math.min(vp.zoom, 1);
    for (const [id, route] of routes) { const d = route.distance(p); if (d < bd) { bd = d; best = id; } }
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

// ── drawing ──
const isSel = (kind, id) => S.selection?.kind === kind && S.selection.id === id;

const FOCUSABLE = ["node", "edge", "ghost", "agent", "agents"];

export function render() {
  const at = now();
  // keep keyboard focus on the same item across the redraw
  const fe = document.activeElement?.closest?.("#world [tabindex]");
  const keep = fe && FOCUSABLE.map(k => [k, fe.dataset[k]]).find(([, v]) => v);
  const all = [...S.visibleLinks, ...S.ghostLinks];
  const pos = id => {
    const n = S.hereIndex.get(id);
    if (n) return { x: n.x, y: n.y };
    const g = S.ghosts.find(g => g.id === id);
    return g ? { x: g.x, y: g.y } : null;
  };
  routes = layout(all, pos, [...S.nodes.map(n => n.id), ...S.ghosts.map(g => g.id)]);
  const flows = new Map(all.map(l => [l.id, flow(l)]));

  el.ghostLinks.innerHTML = S.ghostLinks.map(l => linkSVG(l, flows.get(l.id), true)).join("");
  el.links.innerHTML = S.visibleLinks.map(l => linkSVG(l, flows.get(l.id), false)).join("");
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
    pins += `<g${op}>${pin(r.start, true, st.color)}${pin(r.end, f.done, st.color)}</g>`;
    if (!f.done) {
      const lab = r.label, full = f.short(at);
      const text = badgeWidth(full) * 1.05 <= lab.room - 24 ? full : f.tiny(at);
      const help = ghost ? "" : `${t("«%@» → «%@»: 맥락이 화살표 방향으로 들어가요", title(l.src), title(l.dst))}\n${f.stageText(at)}`;
      tags += `<div class="tag ${f.tagClass}" data-edge="${esc(l.id)}"${ghost ? "" : ' tabindex="0" role="button"'} style="left:${lab.at.x}px;top:${lab.at.y}px;` +
        `border-color:color-mix(in srgb, currentColor 35%, transparent)${ghost ? ";opacity:0.6;pointer-events:none" : ""}"` +
        ` title="${esc(help)}">${esc(text)}</div>`;
    }
  }
  el.pins.innerHTML = pins;
  el.tags.innerHTML = tags;
  el.agents.innerHTML = showAgents() ? S.nodes.map(n => agentStackHTML(n, at)).join("") : "";

  el.empty.hidden = S.nodes.length > 0 || S.ghosts.length > 0;
  // written only when it changes, so a focused button keeps its focus through the 2 s refresh
  if (!el.empty.hidden) setHTML(el.empty, onboardingHTML());
  if (vp.needsFit && S.nodes.length && vp.size.w) fit(); else applyView();
  if (keep) {
    const attr = keep[0] === "agents" ? "data-agents" : `data-${keep[0]}`;
    [...el.world.querySelectorAll(`[${attr}][tabindex]`)].find(x => x.getAttribute(attr) === keep[1])?.focus({ preventScroll: true });
  }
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
    `<path class="${st.moving ? "moving" : ""}" d="${r.d}" fill="none" stroke="${st.color}" stroke-width="${st.width}" stroke-linejoin="round"${dash}/>` +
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
  const cls = ["card", working ? "working" : "", sel ? "selected" : "", shows ? "has-in" : ""].filter(Boolean).join(" ");
  const f = frameAt(n);
  return `<div class="${cls}" data-node="${esc(n.id)}" tabindex="0" role="button" aria-pressed="${sel}" style="left:${f.x}px;top:${f.y}px">
    <div class="title">${esc(title(n.id))}</div>
    <div class="meta-row"><span class="meta" data-full="${esc(meta(false))}" data-compact="${esc(meta(true))}">${meta(false)}</span><span class="glyphs">${glyphs}</span></div>
    ${inc}</div>`;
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
export function setNotices(list) {
  setHTML(el.notices, list.map(m => typeof m === "string" ? `<div class="notice">${esc(m)}</div>`
    : `<div class="notice"><span class="txt">${esc(m.text)}</span><button type="button" class="btn" data-act="${esc(m.act)}"${m.disabled ? " disabled" : ""}>${esc(m.label)}</button></div>`).join(""));
}

function setHTML(node, html) {
  if (node.dataset.html === html) return;
  node.dataset.html = html;
  node.innerHTML = html;
}

export { NODE };
