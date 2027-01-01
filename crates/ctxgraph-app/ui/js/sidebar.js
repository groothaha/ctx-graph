// SessionSidebar + SpaceSection: workspaces, then every conversation (newest first), with search.
import { t } from "./i18n.js";
import { ago, esc, shortPath } from "./fmt.js";
import { icon } from "./icons.js";
import { S, title, sessionTitle, isHere, otherSpaceName, nodeCount, node, usualCwd } from "./store.js";
import { popup } from "./menu.js";
import { addNode, addNodesToSpace, spaceMenu, rowMenu, createSpaceAsk } from "./edits.js";
import { dropAt, dropEnd } from "./canvas.js";

let el = {}, query = "", actions = {}, press = null, dragged = false;
// the list is one Tab stop: this row has tabindex 0, arrow keys move it (survives the 2 s redraw)
let roving = null, lastHTML = null;
const rowKey = r => r.dataset.space != null ? `space:${r.dataset.space}` : `session:${r.dataset.session}`;
const isMac = navigator.platform.startsWith("Mac");

export function mountSidebar(root, on) {
  actions = on;
  root.innerHTML = `
    <div class="search">${icon("search")}<input type="search" name="q" placeholder="${esc(t("제목·내용·폴더 검색"))}"
      aria-label="${esc(t("제목·내용·폴더 검색"))}" spellcheck="false" autocomplete="off"></div>
    <div id="side-list" role="list"></div>
    <div class="side-foot"><button type="button" data-act="settings">${icon("sliders")}<span>${esc(t("설정"))}</span><kbd>${navigator.platform.startsWith("Mac") ? "⌘," : "Ctrl+,"}</kbd></button></div>`;
  el = { input: root.querySelector("input"), list: root.querySelector("#side-list") };
  root.querySelector(".side-foot button").addEventListener("click", () => actions.settings?.());
  el.input.addEventListener("input", () => { query = el.input.value; renderSidebar(); });
  el.input.addEventListener("keydown", e => { if (e.key === "Escape") { el.input.value = ""; query = ""; renderSidebar(); } });
  el.list.addEventListener("click", e => {
    if (dragged) { dragged = false; return; }
    if (e.target.closest('[data-act="newspace"]')) return createSpaceAsk();
    if (e.target.closest('[data-act="newconv"]')) return actions.newConversation?.();
    const sp = e.target.closest("[data-space]");
    if (sp) return actions.space(sp.dataset.space);
    const row = e.target.closest("[data-session]");
    if (row && node(row.dataset.session)) actions.reveal(row.dataset.session);
  });
  // double-click a conversation: into the graph (ListDrag)
  el.list.addEventListener("dblclick", e => {
    const row = e.target.closest("[data-session]");
    if (row) addNode(row.dataset.session);
  });
  el.list.addEventListener("contextmenu", e => {
    if (e.target.closest("input")) return;
    e.preventDefault();
    const r = e.target.getBoundingClientRect?.(), at = !e.clientX && !e.clientY && r ? { x: r.left + 12, y: r.bottom - 4 } : null;
    const sp = e.target.closest("[data-space]"), row = e.target.closest("[data-session]");
    const space = sp && S.spaces.find(x => x.id === sp.dataset.space);
    if (space) popup(spaceMenu(space), at);
    else if (row) popup(rowMenu(row.dataset.session), at);
  });
  bindRowDrag();
}

/** drag a conversation onto the graph (adds it there) or onto a workspace row (adds it to that workspace) */
function bindRowDrag() {
  el.list.addEventListener("pointerdown", e => {
    const row = e.target.closest("[data-session]");
    if (!row || e.button !== 0 || (isMac && e.ctrlKey)) return;
    press = { id: row.dataset.session, x: e.clientX, y: e.clientY, pid: e.pointerId, active: false };
  });
  const target = e => document.elementFromPoint(e.clientX, e.clientY)?.closest("#side-list [data-space]");
  document.addEventListener("pointermove", e => {
    if (!press || e.pointerId !== press.pid) return;
    if (!press.active) {
      if (Math.hypot(e.clientX - press.x, e.clientY - press.y) <= 4) return;
      press.active = true;
      document.body.classList.add("list-drag");
    }
    const p = dropAt(e.clientX, e.clientY, title(press.id), 1);
    const sp = p ? null : target(e);
    for (const r of el.list.querySelectorAll(".space-row.drop")) if (r !== sp) r.classList.remove("drop");
    sp?.classList.add("drop");
  });
  const end = e => {
    if (!press || e.pointerId !== press.pid) return;
    const pr = press;
    press = null;
    if (!pr.active) return;
    dragged = true;
    setTimeout(() => { dragged = false; }, 0);
    document.body.classList.remove("list-drag");
    const p = e.type === "pointerup" ? dropAt(e.clientX, e.clientY, title(pr.id), 1) : null;
    const sp = p || e.type !== "pointerup" ? null : target(e);
    dropEnd();
    for (const r of el.list.querySelectorAll(".space-row.drop")) r.classList.remove("drop");
    if (p) addNode(pr.id, p);
    else if (sp) addNodesToSpace([pr.id], sp.dataset.space);
  };
  document.addEventListener("pointerup", end);
  document.addEventListener("pointercancel", end);
}

export const focusSearch = () => { el.input?.focus(); el.input?.select(); };

function filtered() {
  const q = query.trim().toLowerCase();
  if (!q) return S.sessions.slice(0, 400);
  return S.sessions.filter(s =>
    [title(s.session_id), sessionTitle(s), s.first_prompt ?? "", s.last_prompt ?? "", s.cwd ?? ""].some(v => v.toLowerCase().includes(q))
    || s.session_id.startsWith(q));
}

export function renderSidebar(scanning = false) {
  if (!el.list) return;
  const keep = el.list.scrollTop;
  let h = "";
  if (!query.trim()) {
    const add = t("새 작업 공간");
    h += `<div class="sec-head"><span>${esc(t("작업 공간"))}</span><button type="button" class="sec-add" data-act="newspace"
      aria-label="${esc(add)}" title="${esc(`${add} (${isMac ? "⇧⌘N" : "Ctrl+Shift+N"})`)}">${icon("plus")}</button></div>`;
    S.spaces.forEach((sp, i) => {
      const cur = sp.id === S.space, n = nodeCount(sp.id);
      const help = (cur ? t("지금 공간") : t("이 공간으로 가기")) + t(" · 노드 %lld", n) + (i < 9 ? ` · ${isMac ? "⌘" : "Ctrl+"}${i + 1}` : "");
      h += `<button class="space-row ${cur ? "current" : ""}" data-space="${esc(sp.id)}" title="${esc(help)}" ${cur ? 'aria-current="true"' : ""}>
        <span class="ic">${icon(cur ? "stackFill" : "stack")}</span><span class="name">${esc(sp.name)}</span>
        <span class="count">${n > 0 ? n : ""}</span></button>`;
    });
  }
  const list = filtered();
  const usual = usualCwd(S.sessions.slice(0, 300).map(s => s.cwd));
  const nc = t("새 대화");
  h += query.trim() ? `<div class="sec-head">${esc(t("검색 결과 %lld개", list.length))}</div>`
    : `<div class="sec-head"><span>${esc(t("대화"))}</span><button type="button" class="sec-new" data-act="newconv"
      title="${esc(`${nc} (${isMac ? "⌘T" : "Ctrl+T"})`)}">${icon("compose")}${esc(nc)}</button></div>`;
  for (const s of list) {
    const id = s.session_id, elsewhere = otherSpaceName(id), here = isHere(id);
    const folder = s.cwd != null && s.cwd !== usual ? shortPath(s.cwd) : null;
    const meta = [ago(s.mtime), t("%lld턴", s.n_prompts ?? 0), ...(folder ? [folder] : []), ...(elsewhere ? [`«${elsewhere}»`] : [])].join(" · ");
    const live = s.live_status;
    const dot = live === "busy" ? "busy" : live != null ? "open" : "";
    const dotHelp = live === "busy" ? t("Claude 가 답하는 중") : live == null ? t("닫혀 있음") : t("열려 있음 (대기)");
    const sel = S.selection?.kind === "node" && S.selection.id === id;
    const inGraph = !!node(id);
    h += `<div class="sess-row ${sel ? "selected" : ""}" data-session="${esc(id)}" role="listitem" tabindex="0"
      title="${esc(elsewhere ? t("«%@» 공간 그래프에 있음", elsewhere) : inGraph ? "" : t("끌어서 그래프에 놓거나 더블클릭해서 추가"))}" style="${inGraph ? "cursor:pointer" : ""}">
      <span class="dot ${dot}" title="${esc(dotHelp)}"></span>
      <div class="body"><div class="t">${esc(title(id))}</div><div class="m">${esc(meta)}</div></div>
      ${here ? `<span class="g" title="${esc(t("이 공간 그래프에 있음"))}">${icon("graph")}</span>` : ""}</div>`;
  }
  if (!S.sessions.length) {
    h += `<div class="side-empty">${esc(scanning ? t("대화 기록 읽는 중…") : t("대화 기록이 없어요"))}</div>`;
  }
  if (h === lastHTML) return;   // the 2 s poll: nothing changed, keep the DOM (and the focus) as it is
  lastHTML = h;
  // a rewrite drops the focused row: put the focus back on its new copy (browsers differ on whether that fires focusout)
  const a = document.activeElement, was = el.list.contains(a) ? a.closest("[data-space], [data-session]") : null;
  el.list.innerHTML = h;
  el.list.scrollTop = keep;
  rove();
  if (was) listRows().find(r => rowKey(r) === rowKey(was))?.focus({ preventScroll: true });
}

const listRows = () => [...el.list.querySelectorAll("[data-space], [data-session]")];
function rove() {
  const rows = listRows();
  const cur = rows.find(r => rowKey(r) === roving) ?? rows.find(r => r.classList.contains("current")) ?? rows[0];
  for (const r of rows) r.tabIndex = r === cur ? 0 : -1;
}

export function bindRowKeys() {
  el.list.addEventListener("focusin", e => {
    const r = e.target.closest?.("[data-space], [data-session]");
    if (r && rowKey(r) !== roving) { roving = rowKey(r); rove(); }
  });
  el.list.addEventListener("keydown", e => {
    const move = { ArrowDown: 1, ArrowUp: -1, Home: -Infinity, End: Infinity }[e.key];
    if (move !== undefined && !e.target.closest("input") && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const rows = listRows(), i = rows.indexOf(e.target.closest("[data-space], [data-session]"));
      if (i < 0 || !rows.length) return;
      e.preventDefault();
      const to = rows[Math.max(0, Math.min(rows.length - 1, Number.isFinite(move) ? i + move : move < 0 ? 0 : rows.length - 1))];
      roving = rowKey(to);
      rove();
      to.focus();
      return;
    }
    if (e.key !== "Enter" && e.key !== " ") return;
    if (e.target.closest("input")) return;
    e.preventDefault();
    const row = e.target.closest("[data-session]");
    if (!row) return;
    // in the graph: show it; not yet: add it (double-click does the same)
    if (node(row.dataset.session)) actions.reveal(row.dataset.session); else addNode(row.dataset.session);
  });
}
