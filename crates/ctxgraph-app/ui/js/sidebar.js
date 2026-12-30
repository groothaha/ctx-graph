// SessionSidebar + SpaceSection: workspaces, then every conversation (newest first), with search.
import { t } from "./i18n.js";
import { ago, esc, shortPath } from "./fmt.js";
import { icon } from "./icons.js";
import { S, title, sessionTitle, isHere, otherSpaceName, nodeCount, node, usualCwd } from "./store.js";

let el = {}, query = "", actions = {};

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
    const sp = e.target.closest("[data-space]");
    if (sp) return actions.space(sp.dataset.space);
    const row = e.target.closest("[data-session]");
    if (row && node(row.dataset.session)) actions.reveal(row.dataset.session);
  });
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
    h += `<div class="sec-head">${esc(t("작업 공간"))}</div>`;
    S.spaces.forEach((sp, i) => {
      const cur = sp.id === S.space, n = nodeCount(sp.id);
      const help = (cur ? t("지금 공간") : t("이 공간으로 가기")) + t(" · 노드 %lld", n) + (i < 9 ? ` · ⌃${i + 1}` : "");
      h += `<button class="space-row ${cur ? "current" : ""}" data-space="${esc(sp.id)}" title="${esc(help)}" ${cur ? 'aria-current="true"' : ""}>
        <span class="ic">${icon(cur ? "stackFill" : "stack")}</span><span class="name">${esc(sp.name)}</span>
        <span class="count">${n > 0 ? n : ""}</span></button>`;
    });
  }
  const list = filtered();
  const usual = usualCwd(S.sessions.slice(0, 300).map(s => s.cwd));
  h += `<div class="sec-head">${esc(query.trim() ? t("검색 결과 %lld개", list.length) : t("대화"))}</div>`;
  for (const s of list) {
    const id = s.session_id, elsewhere = otherSpaceName(id), here = isHere(id);
    const folder = s.cwd != null && s.cwd !== usual ? shortPath(s.cwd) : null;
    const meta = [ago(s.mtime), t("%lld턴", s.n_prompts ?? 0), ...(folder ? [folder] : []), ...(elsewhere ? [`«${elsewhere}»`] : [])].join(" · ");
    const live = s.live_status;
    const dot = live === "busy" ? "busy" : live != null ? "open" : "";
    const dotHelp = live === "busy" ? t("Claude 가 답하는 중") : live == null ? t("닫혀 있음") : t("열려 있음 (대기)");
    const sel = S.selection?.kind === "node" && S.selection.id === id;
    const inGraph = !!node(id);
    h += `<div class="sess-row ${sel ? "selected" : ""}" data-session="${esc(id)}" role="listitem" ${inGraph ? 'tabindex="0"' : ""}
      title="${esc(elsewhere ? t("«%@» 공간 그래프에 있음", elsewhere) : "")}" style="${inGraph ? "cursor:pointer" : ""}">
      <span class="dot ${dot}" title="${esc(dotHelp)}"></span>
      <div class="body"><div class="t">${esc(title(id))}</div><div class="m">${esc(meta)}</div></div>
      ${here ? `<span class="g" title="${esc(t("이 공간 그래프에 있음"))}">${icon("graph")}</span>` : ""}</div>`;
  }
  if (!S.sessions.length) {
    h += `<div class="side-empty">${esc(scanning ? t("대화 기록 읽는 중…") : t("대화 기록이 없어요"))}</div>`;
  }
  el.list.innerHTML = h;
  el.list.scrollTop = keep;
}

export function bindRowKeys() {
  el.list.addEventListener("keydown", e => {
    if (e.key !== "Enter" && e.key !== " ") return;
    if (e.target.closest("input")) return;
    e.preventDefault();
    const row = e.target.closest("[data-session]");
    if (row && node(row.dataset.session)) actions.reveal(row.dataset.session);
  });
}
