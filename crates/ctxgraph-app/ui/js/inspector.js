// InspectorPanel: node, link (context flow) and agent details, floating over the graph. Names, links, workspaces
// and arrow directions are edited here as in the Mac app (Panels.swift).
import { t } from "./i18n.js";
import { ago, esc, shortPath, oneLine, time, duration, num, now } from "./fmt.js";
import { icon } from "./icons.js";
import {
  S, node, session, title, sources, targets, otherSpaceName, spaceName, flow, linkId, pair, agent, agentState,
  kindLabel, scope, placeTitle, isBusy, isHere, sessionTitle,
} from "./store.js";
import { popup } from "./menu.js";
import { setLabel, setLinked, unlink, unlinkPair, setDirection, summarize, isLaunching, removeNode, modelMenu, spacesMenu,
         moreMenu } from "./edits.js";
import { orderedAgents, stateText } from "./canvas.js";
import { hasTab, scopeStale, reopenForScope } from "./terms.js";
import { run } from "./edits.js";

const isMac = navigator.userAgent.includes("Mac");

let el = null, api = null, actions = {};
let picking = null;             // the open "choose conversations to link" list: {id, dir: "in"|"out", q}
let rerendering = false;
const previews = new Map();     // sid → {key, data, loading}
const details = new Map();      // agent id → {key, data}

export function mountInspector(root, invoke, on) {
  el = root;
  api = invoke;
  actions = on;
  root.addEventListener("click", e => {
    const b = e.target.closest("[data-act]");
    if (!b) return;
    const a = b.dataset.act, id = b.dataset.id;
    if (a === "close") { S.selection = null; actions.changed(); }
    else if (a === "reveal") actions.reveal(id);
    else if (a === "edge") { S.selection = { kind: "edge", id }; actions.changed(); }
    else if (a === "agent") { S.selection = { kind: "agent", id }; actions.changed(); }
    else if (a === "node") { S.selection = { kind: "node", id }; actions.changed(); }
    else if (a === "reload") { previews.delete(id); renderInspector(); }
    else if (a === "text") showSheet(id);
    else if (a === "term") actions.open?.(id);
    else if (a === "agent-open") { S.selection = null; actions.changed(); actions.open?.(id); }
    else if (a === "agent-log") revealAgentLog(api, id, actions.notice);
    else if (a === "unlink") unlink(b.dataset.src, b.dataset.dst);
    else if (a === "pick") { picking = picking?.dir === b.dataset.dir && picking.id === id ? null : { id, dir: b.dataset.dir, q: "" }; renderInspector(); }
    else if (a === "summarize") summarize(id, true);
    else if (a === "remove") removeNode(id);
    else if (a === "cut") unlink(b.dataset.src, b.dataset.dst);
    else if (a === "cut-both") unlinkPair(b.dataset.src, b.dataset.dst);
    else if (a === "folder-add") addFolders(id);
    else if (a === "folder-here") run([{ op: "place.add", path: b.dataset.path, node: id }]);
    else if (a === "folder-manage") actions.settings?.("places");
    else if (a === "scope-reopen") reopenForScope(id);
    else if (a === "model" || a === "spaces" || a === "more") {
      const r = b.getBoundingClientRect();
      popup((a === "model" ? modelMenu : a === "spaces" ? spacesMenu : moreMenu)(id), { x: r.left, y: r.bottom + 2 });
    }
  });
  root.addEventListener("change", e => {
    const c = e.target;
    if (c.matches('input[type="checkbox"][data-other]') && picking) {
      const { id, dir } = picking, o = c.dataset.other;
      setLinked(dir === "in" ? o : id, dir === "in" ? id : o, c.checked);
    } else if (c.matches('input[type="radio"][name="dir"]')) setDirection(c.dataset.a, c.dataset.b, c.value);
    else if (c.matches('input[type="radio"][name="limited"]')) run([{ op: "node.limited", id: c.dataset.id, on: c.value === "1" }]);
    else if (c.matches("input[data-folder]")) run([{ op: "node.folder", id: c.dataset.id, place: Number(c.dataset.folder), on: c.checked }]);
    else if (c.matches("input[data-strict]")) run([{ op: "node.strict", id: c.dataset.id, on: c.checked }]);
  });
  root.addEventListener("input", e => {
    if (e.target.matches('input[data-keep="pick"]') && picking) { picking.q = e.target.value; renderInspector(); }
  });
  // the name: Return saves, Escape puts it back, leaving the field saves (only if it changed — a temporary
  // title like "new conversation" must not become a name just by looking at it)
  root.addEventListener("keydown", e => {
    const i = e.target;
    if (!i.matches?.("input.name")) return;
    if (e.key === "Enter") { e.preventDefault(); i.blur(); }
    else if (e.key === "Escape") { e.preventDefault(); i.value = title(i.dataset.id); i.blur(); }
  });
  root.addEventListener("focusout", e => {
    if (rerendering || !e.target.matches?.("input.name")) return;
    const id = e.target.dataset.id, v = e.target.value;
    if (v.trim() !== title(id)) setLabel(id, v);
  });
}

export function renderInspector() {
  if (!el) return;
  const sel = S.selection;
  let h = "";
  if (sel?.kind === "node" && node(sel.id)) h = nodeHTML(node(sel.id));
  else if (sel?.kind === "edge") {
    const l = S.links.find(l => l.id === sel.id);
    if (l && pair(l.src, l.dst)) h = edgeHTML(l);
  } else if (sel?.kind === "agent" && agent(sel.id)) h = agentHTML(agent(sel.id));
  if (!h) { el.hidden = true; el.innerHTML = ""; return; }
  const keep = el.hidden ? 0 : el.scrollTop, same = el.dataset.sel === `${sel.kind}:${sel.id}`;
  // a field being typed in survives the redraw (the graph refreshes every 2 s)
  const f = document.activeElement, field = same && el.contains(f) && f.dataset.keep
    ? { key: f.dataset.keep, value: f.value, a: f.selectionStart, b: f.selectionEnd } : null;
  el.hidden = false;
  el.dataset.sel = `${sel.kind}:${sel.id}`;
  rerendering = true;
  el.innerHTML = `<button class="close" data-act="close" aria-label="${esc(t("닫기"))}" title="${esc(t("닫기 (esc)"))}">${icon("close")}</button>${h}`;
  rerendering = false;
  el.scrollTop = same ? keep : 0;
  if (field) {
    const i = el.querySelector(`[data-keep="${field.key}"]`);
    if (i) { i.value = field.value; i.focus({ preventScroll: true }); try { i.setSelectionRange(field.a, field.b); } catch { /* not a text field */ } }
  }
}

/** cut in the middle like the Mac app (".truncationMode(.middle)"): d0a1b2c3-0000-…00-000000000003 */
const middle = (s, n) => (s.length <= n ? s : s.slice(0, Math.ceil((n - 1) / 2)) + "…" + s.slice(s.length - Math.floor((n - 1) / 2)));
const row = (k, v, cls = "") => `<div class="k">${esc(k)}</div><div class="v ${cls}">${v}</div>`;
const liveText = s => (s === "busy" ? t("작업 중") : s != null ? t("열려 있음 (대기)") : t("닫혀 있음"));
const dot = s => `<span class="agent-dot ${s === "busy" ? "running" : ""}" style="${s === "busy" ? "" : s != null ? "border:1.2px solid var(--text-2)" : ""}"></span>`;
const link = (id, act = "reveal") => `<button class="lnk" data-act="${act}" data-id="${esc(id)}">${esc(title(id))}</button>`;

const menuBtn = (act, id, text, help) =>
  `<button type="button" class="lnk menu" data-act="${act}" data-id="${esc(id)}" aria-haspopup="menu" title="${esc(help)}">${esc(text)}${icon("chevronDown")}</button>`;

function nodeHTML(n) {
  const s = session(n.id);
  const incoming = sources(n.id), outgoing = targets(n.id);
  const model = S.snap?.models?.find(m => m.id === (n.modelID ?? "claude"))?.name ?? t("Claude (구독 · 기본 모델)");
  // link candidates: this workspace first, then cards elsewhere (context flows across workspaces)
  const others = [...S.nodes.filter(m => m.id !== n.id), ...S.allNodes.filter(m => !isHere(m.id))].map(m => m.id);
  const busy = isBusy(n.id) || isLaunching(n.id);
  const mac = navigator.platform.startsWith("Mac");
  let h = `<div class="insp">
    <div class="name-box"><input class="name" data-keep="name" data-id="${esc(n.id)}" value="${esc(title(n.id))}"
      placeholder="${esc(s ? sessionTitle(s) : n.id.slice(0, 8))}" aria-label="${esc(t("이름"))}" spellcheck="false" autocomplete="off">
      <div class="hint">${esc(t("이름을 바꾸면 그래프와 주입되는 요약 제목에 쓰여요 (Return 으로 저장)"))}</div></div>
    <div class="grid">
      ${row(t("inspector.folder"), `<span class="sel">${esc(shortPath(n.cwd ?? s?.cwd))}</span>`)}
      ${row(t("마지막 활동"), esc(`${ago(s?.mtime)} · ${t("%lld턴", s?.n_prompts ?? 0)}`))}
      ${row(t("상태"), `${dot(s?.live_status)}${esc(liveText(s?.live_status))}`)}
      ${row(t("inspector.model"), menuBtn("model", n.id, model, t("이 대화를 열 때 쓰는 모델. 열려 있으면 새 모델로 다시 열어요")))}
      ${row(t("inspector.workspace"), menuBtn("spaces", n.id, n.spaces.map(spaceName).join(", "),
        t("체크한 공간마다 이 대화가 보여요 (위치는 공간마다 따로, 맥락 연결은 하나). 옮기면 열린 터미널 탭도 같이 가요")))}
      ${row(t("세션"), `<span class="mono sel" style="font-size:11px" title="${esc(n.id)}">${esc(middle(n.id, 30))}</span>`, "trunc")}
    </div>
    <div class="acts"><button type="button" class="btn" data-act="term" data-id="${esc(n.id)}"
      title="${esc(t("오른쪽 터미널에서 이 대화를 이어서 써요 (노드 더블클릭, ⌘↩)").replace("⌘↩", mac ? "⌘↩" : "Ctrl+Enter"))}">${esc(hasTab(n.id) ? t("터미널 탭으로 가기") : t("터미널에서 열기"))}</button>
      <button type="button" class="btn icon-btn" data-act="more" data-id="${esc(n.id)}" aria-haspopup="menu" aria-label="${esc(t("더 보기"))}" title="${esc(t("더 보기"))}">${icon("ellipsis")}</button></div>
    <hr>
    ${linkList(n.id, "in", t("받는 맥락"), "arrowDownLeft", t("이 대화로 들어오는 맥락이 없어요."), incoming, others, t("받아올 대화 고르기…"))}
    ${linkList(n.id, "out", t("보내는 곳"), "arrowUpRight", t("이 대화의 맥락을 받는 곳이 없어요."), outgoing, others, t("보낼 대화 고르기…"))}`;
  if (incoming.length) h += previewHTML(n);
  const agents = S.agents.get(n.id);
  if (agents?.length) h += `<hr>${agentList(t("부른 에이전트"), agents)}`;
  if (S.settings.experimental === "1" || n.writeLimited || n.writeStrict) h += `<hr>${scopeHTML(n)}`;
  h += `<hr><div class="sec"><h2><span class="sp">${esc(t("요약"))}</span><button type="button" class="btn small" data-act="summarize" data-id="${esc(n.id)}"${busy ? " disabled" : ""}>${esc(t("지금 요약"))}</button></h2>${summaryStatus(n)}`;
  if (n.summaryError) h += `<div class="err sel">${esc(n.summaryError)}</div>`;
  if (n.delta) h += `<div class="delta"><div class="h">${esc(t("최근 변경"))}</div><div class="text sel">${esc(n.delta)}</div></div>`;
  h += n.summary ? `<div class="text sel">${esc(n.summary)}</div>`
    : `<div class="muted">${esc(t("아직 요약이 없어요. 이 대화의 맥락을 다른 대화로 보내면 자동으로 만들어져요."))}</div>`;
  h += `</div><hr><div><button type="button" class="btn danger" data-act="remove" data-id="${esc(n.id)}">${esc(n.spaces.some(x => x !== S.space) ? t("이 공간에서 빼기") : t("그래프에서 빼기"))}</button></div></div>`;
  return h;
}

/** LinkList: who this card receives from (dir "in") or sends to ("out"), each with ×, and a checklist to add more */
function linkList(id, dir, head, sym, empty, ids, others, addLabel) {
  let h = `<div class="sec"><h2>${icon(sym)}${esc(head)}</h2>`;
  if (!ids.length) h += `<div class="muted">${esc(empty)}</div>`;
  for (const m of ids) {
    const sp = otherSpaceName(m);
    const [src, dst] = dir === "in" ? [m, id] : [id, m];
    h += `<div class="row">${link(m)}${sp ? `<span class="pill" title="${esc(t("다른 작업 공간 «%@» 의 대화 — 누르면 그 공간으로 가요", sp))}">${esc(sp)}</span>` : ""}
      <button type="button" class="x" data-act="unlink" data-src="${esc(src)}" data-dst="${esc(dst)}" aria-label="${esc(t("이 방향 연결 끊기"))}" title="${esc(t("이 방향 연결 끊기"))}">${icon("close")}</button></div>`;
  }
  const open = picking?.id === id && picking.dir === dir;
  h += `<div><button type="button" class="lnk add" data-act="pick" data-dir="${dir}" data-id="${esc(id)}" aria-expanded="${open}"${!others.length ? " disabled" : ""}>${esc(addLabel)}</button></div>`;
  if (open) h += pickerHTML(head, new Set(ids), others, picking.q);
  return h + `</div>`;
}

/** LinkPicker: tick conversations to link them right away */
function pickerHTML(head, chosen, all, q) {
  const k = q.trim().toLowerCase();
  const shown = all.filter(m => !k || title(m).toLowerCase().includes(k))
    .sort((x, y) => (isHere(x) ? 0 : 1) - (isHere(y) ? 0 : 1) || title(x).localeCompare(title(y)));
  let h = `<div class="picker" role="group" aria-label="${esc(head)}">
    <input type="search" data-keep="pick" value="${esc(q)}" placeholder="${esc(t("검색"))}" aria-label="${esc(t("검색"))}" spellcheck="false" autocomplete="off">
    <div class="plist">`;
  for (const m of shown) {
    const sp = otherSpaceName(m), where = (sp ? t("«%@» 공간 · ", sp) : "") + shortPath(node(m)?.cwd);
    h += `<label class="prow"><input type="checkbox" data-other="${esc(m)}"${chosen.has(m) ? " checked" : ""}>
      <span class="pb"><span class="pt">${esc(title(m))}</span><span class="ps" translate="no">${esc(where)}</span></span></label>`;
  }
  if (!shown.length) h += `<div class="muted">${esc(t("맞는 대화가 없어요"))}</div>`;
  return h + `</div><div class="hint">${esc(t("체크한 대화가 바로 연결돼요"))}</div></div>`;
}

function summaryStatus(n) {
  const v = n.version;
  let ic, text;
  if (isBusy(n.id)) { ic = `<span class="agent-dot running"></span>`; text = v > 0 ? t("v%lld 갱신 중…", v) : t("요약 중…"); }
  else if (n.summaryError != null) { ic = `<span class="c-fail">${icon("warn", "fill")}</span>`; text = v > 0 ? t("v%lld · 갱신 실패", v) : t("요약 실패"); }
  else if (n.jobPending) { ic = icon("clock"); text = v > 0 ? t("v%lld · 갱신 대기", v) : t("요약 대기"); }
  else if (v > 0) { ic = icon("textLines"); text = t("요약 v%lld · %@", v, ago(n.summaryAt)); }
  else { ic = icon("circleDashed"); text = t("요약 없음"); }
  return `<div class="status">${ic}<span>${esc(text)}</span></div>`;
}

// the conversation's work folders (WriteScopeSection): where it may create and edit files, chosen from the
// Settings → Folders list; strict mode also fences in shell commands (a macOS sandbox, applied on reopening)
function scopeHTML(n) {
  const chosen = S.nodePlaces.get(n.id) ?? new Set(), id = esc(n.id);
  const cwd = n.cwd ?? session(n.id)?.cwd;
  const seg = (v, label) => `<label><input type="radio" name="limited" value="${v}" data-id="${id}"${n.writeLimited === (v === "1") ? " checked" : ""}><span>${esc(label)}</span></label>`;
  let h = `<div class="sec scope"><h2>${icon("folder", n.writeLimited ? "filled" : "")}${esc(t("작업 폴더"))}</h2>
    <fieldset class="seg"><legend class="sr">${esc(t("작업 폴더"))}</legend>${seg("0", t("정하지 않음"))}${seg("1", t("고른 폴더에 모으기"))}</fieldset>`;
  if (n.writeLimited) {
    if (!S.places.length) h += `<div class="muted">${esc(t("폴더 목록이 비어 있어요. 아래에서 추가하세요."))}</div>`;
    for (const p of S.places) {
      h += `<label class="folder"><input type="checkbox" data-folder="${p.id}" data-id="${id}"${chosen.has(p.id) ? " checked" : ""}>
        <span><span class="ft">${esc(placeTitle(p))}</span><span class="fp${p.exists ? "" : " bad"}" translate="no">${esc(shortPath(p.path) + (p.exists ? "" : t(" (없음)")))}</span></span></label>`;
    }
    const here = cwd && !S.places.some(p => p.path === cwd)
      ? `<button type="button" class="btn small" data-act="folder-here" data-id="${id}" data-path="${esc(cwd)}" title="${esc(shortPath(cwd))}">${esc(t("이 대화 폴더 추가"))}</button>` : "";
    h += `<div class="acts"><button type="button" class="btn small" data-act="folder-add" data-id="${id}">${esc(t("폴더 추가…"))}</button>${here}
      <span class="sp"></span><button type="button" class="lnk" data-act="folder-manage" data-id="${id}">${esc(t("목록 관리"))}</button></div>`;
    if (!S.places.some(p => chosen.has(p.id))) h += `<div class="err">${icon("warn", "fill")}${esc(t("폴더를 하나 이상 골라 주세요. 지금은 이 대화가 파일을 만들 곳이 없어요."))}</div>`;
    h += `<div class="hint">${esc(t("이 대화가 만들고 고치는 파일을 고른 폴더 안으로 모아요. Claude 에게 폴더를 알려 주고, 편집 도구로 밖에 파일을 만들려 하면 폴더 안에 다시 만들게 해요. 다른 곳은 읽기만 하고, 설치·캐시·임시 파일은 평소처럼 돼요."))}</div>`;
    // the sandbox is macOS's sandbox-exec: elsewhere the switch only shows to turn an old one off
    if ((S.settings.experimental === "1" && isMac) || n.writeStrict) {
      h += `<label class="folder" title="${esc(t("앱 터미널에서 Claude 를 운영체제 샌드박스로 감싸 셸 명령으로도 폴더 밖에 못 쓰게 해요. 패키지 설치처럼 밖에 쓰는 명령도 막혀요. 다시 열어야 적용"))}">
        <input type="checkbox" data-strict data-id="${id}"${n.writeStrict ? " checked" : ""}><span class="ft">${esc(t("셸 명령도 엄격하게 막기"))}</span></label>`;
    }
  }
  if (scopeStale(n.id)) {
    h += `<div class="stale">${icon("reload")}<div><div>${esc(t("열려 있는 터미널은 이전 설정으로 실행 중이에요. 셸 명령 막기를 적용하려면 다시 열어야 해요 (대화는 이어져요)."))}</div>
      <button type="button" class="btn small" data-act="scope-reopen" data-id="${id}">${esc(t("지금 다시 열기"))}</button></div></div>`;
  }
  return h + `</div>`;
}

async function addFolders(id) {
  const n = node(id), cwd = n?.cwd ?? session(id)?.cwd ?? null;
  let paths = [];
  try { paths = await api("pick_folders", { title: t("이 대화의 파일을 모아 둘 폴더를 고르세요"), start: cwd }); } catch (e) { actions.notice?.(String(e)); }
  if (paths.length) await run(paths.map(path => ({ op: "place.add", path, node: id })));
}

// ── what the next message would receive (ctxgraph preview) ──
function previewKey(n) {
  return n.id + "|" + sources(n.id).map(src => `${src}:${node(src)?.version ?? 0}:${S.received.get(linkId(src, n.id))?.version ?? -1}`).join(",");
}

function previewHTML(n) {
  const key = previewKey(n);
  let p = previews.get(n.id);
  if (!p || p.key !== key) {
    p = { key, data: p?.data ?? null, loading: true };
    previews.set(n.id, p);
    api("preview", { sid: n.id }).then(d => { p.data = d; }, () => { p.data = null; })
      .finally(() => { p.loading = false; if (S.selection?.id === n.id) renderInspector(); });
  }
  let h = `<div class="sec"><h2>${icon("textPlus")}${esc(t("다음 메시지에 들어갈 맥락"))}<span class="sp"></span>
    <button class="lnk" data-act="reload" data-id="${esc(n.id)}" title="${esc(t("다시 불러오기"))}" aria-label="${esc(t("미리보기 다시 불러오기"))}" style="color:var(--text-2)">${icon("reload")}</button></h2>`;
  const d = p.data;
  if (d) {
    for (const i of d.items) {
      const [ic, text, cls] = {
        full: ["doc", t("전체 요약 v%lld", i.version), "c-flow"],
        delta: ["plusMinus", t("바뀐 부분만 (v%lld → v%lld)", i.version - 1, i.version), "c-flow"],
        same: ["check", t("이미 받음 (v%lld) — 안 들어가요", i.version), "c-meta"],
      }[i.mode] ?? ["circleDashed", t("아직 요약이 없어요"), "c-meta"];
      h += `<div class="pv-row"><span class="ic ${cls}">${icon(ic)}</span><span class="n">«${esc(oneLine(i.title, 22))}»</span><span class="${cls}">${esc(text)}</span></div>`;
    }
    for (const g of d.gone) h += `<div class="muted">${esc(t("«%@» — 연결이 끊겼다는 안내가 한 번 들어가요", oneLine(g, 24)))}</div>`;
    const chars = d.text == null ? t("새로 들어갈 내용이 없어요 — 다 받은 상태예요")
      : t("%@자", num(d.chars)) + (d.chars > d.budget ? t(" (%@자에서 잘라 넣어요)", num(d.budget)) : "");
    h += `<div class="row"><span class="c-meta tnum" style="flex:1">${esc(chars)}</span>` +
      (d.text != null ? `<button class="btn" data-act="text" data-id="${esc(n.id)}">${esc(t("내용 보기"))}</button>` : "") + `</div>`;
  } else if (!p.loading) h += `<div class="muted">${esc(t("미리보기를 불러오지 못했어요"))}</div>`;
  return h + `</div>`;
}

function showSheet(sid) {
  const d = previews.get(sid)?.data;
  if (!d?.text) return;
  // a real modal dialog: focus stays inside, Esc closes it, the graph's shortcuts wait, focus goes back where it was
  const opener = document.activeElement;
  const sheet = document.createElement("dialog");
  sheet.id = "sheet";
  sheet.setAttribute("aria-labelledby", "sheet-title");
  sheet.innerHTML = `<div class="box">
    <div class="head"><b id="sheet-title">${esc(t("«%@» 다음 메시지에 들어갈 맥락", oneLine(title(sid), 30)))}</b>
      <button class="btn" data-copy>${esc(t("복사"))}</button><button class="btn" data-close>${esc(t("닫기"))}</button></div>
    <pre tabindex="0"></pre>
    <div class="foot">${esc(t("메시지를 보내면 Claude 에게 '추가 맥락'으로 같이 들어가요 (대화 화면에는 안 보여요). 미리보기는 아무것도 기록하지 않아요."))}</div></div>`;
  sheet.querySelector("pre").textContent = d.text;
  sheet.addEventListener("close", () => { sheet.remove(); opener?.focus?.({ preventScroll: true }); });
  sheet.addEventListener("click", e => {
    if (e.target === sheet || e.target.closest("[data-close]")) sheet.close();   // the dim area around the box is the dialog
    if (e.target.closest("[data-copy]")) navigator.clipboard?.writeText(d.text);
  });
  document.body.appendChild(sheet);
  sheet.showModal();
  sheet.querySelector("[data-close]").focus();
}

// ── a link: who sends, who receives, where the context is ──
function edgeHTML(l) {
  const p = pair(l.src, l.dst);
  const a = title(p.a), b = title(p.b);
  const tail = t("메시지를 보낼 때마다 최신 요약이 들어가요 (처음엔 전체, 그 뒤엔 바뀐 부분만).");
  const explain = p.ab && p.ba ? t("두 대화가 서로의 맥락을 받아요. %@", tail)
    : p.ab ? t("«%@» 에서 «%@» 의 맥락을 받아요. %@", b, a, tail) : t("«%@» 에서 «%@» 의 맥락을 받아요. %@", a, b, tail);
  const dir = p.ab && p.ba ? "both" : p.ab ? "forward" : "backward";
  const reversed = S.links.find(x => x.src === l.dst && x.dst === l.src);
  const radio = (v, text) => `<label><input type="radio" name="dir" value="${v}" data-a="${esc(p.a)}" data-b="${esc(p.b)}"${dir === v ? " checked" : ""}><span>${esc(text)}</span></label>`;
  return `<div class="insp" style="gap:14px">
    <h2 style="font-size:13px">${esc(t("맥락 흐름"))}</h2>
    <div class="sec" style="gap:4px">${link(l.src)}<span style="color:var(--accent);padding-left:2px" aria-label="${esc(t("맥락이 아래로 흐름"))}">${icon("arrowDown")}</span>${link(l.dst)}</div>
    <div class="hint" style="margin:0">${esc(t("화살표 양끝의 동그라미를 끌어 다른 노드에 붙이면 보내는 쪽·받는 쪽을 바꿀 수 있어요."))}</div>
    <fieldset class="dirs"><legend class="sr">${esc(t("방향"))}</legend>
      ${radio("forward", `${oneLine(a, 18)} → ${oneLine(b, 18)}`)}${radio("backward", `${oneLine(b, 18)} → ${oneLine(a, 18)}`)}${radio("both", t("양방향 (서로 공유)"))}</fieldset>
    <div class="muted" style="font-size:12px">${esc(explain)}</div>
    <div class="sec"><div style="font-size:12px;font-weight:600">${esc(t("전달 상태"))}</div>${flowSteps(l)}${reversed ? flowSteps(reversed) : ""}</div>
    <div class="acts"><button type="button" class="btn danger" data-act="cut" data-src="${esc(l.src)}" data-dst="${esc(l.dst)}">${esc(t("이 화살표 끊기"))}</button>
      ${p.ab && p.ba ? `<button type="button" class="btn danger" data-act="cut-both" data-src="${esc(p.a)}" data-dst="${esc(p.b)}">${esc(t("양쪽 다 끊기"))}</button>` : ""}</div>
  </div>`;
}

function flowSteps(l) {
  const f = flow(l);
  if (!f) return "";
  const at = now();
  const s = title(l.src), tt = title(l.dst), sNode = node(l.src);
  const d1 = f.sourceLast != null ? `${time(f.sourceLast)} (${ago(f.sourceLast)})` : "—";
  const s1 = f.stage === "sourceActive" ? "active" : "done";
  const t2 = f.version > 0 ? t("요약 v%lld", f.version) : t("요약");
  let d2 = t("아직 없음");
  if (f.version > 0) {
    d2 = f.summaryUpTo != null ? t("%@ 까지 담음", time(f.summaryUpTo)) : "";
    if (sNode?.summaryAt != null) d2 += " · " + t("%@ 만듦", time(sNode.summaryAt));
  }
  const upstream = ["summarizing", "scheduled", "stale", "failed", "noSummary", "sourceActive"];
  const n2 = upstream.includes(f.stage) ? f.stageText(at) : null;
  const s2 = ["ready", "delivered"].includes(f.stage) ? "done" : ["stale", "failed"].includes(f.stage) ? "warn" : "active";
  let d3 = t("아직 안 받음");
  if (f.received) {
    d3 = `v${f.received.version}`;
    if (f.received.srcAt != null) d3 += " · " + t("%@ 까지 내용", time(f.received.srcAt));
    d3 += " · " + t("%@ 받음", time(f.received.at));
  }
  const n3 = ["ready", "paused"].includes(f.stage) ? f.stageText(at) : null;
  const s3 = f.done ? "done" : f.stage === "ready" ? "active" : f.stage === "paused" ? "paused" : "idle";
  let lag;
  if (f.done) lag = t("최신 내용까지 전달됐어요");
  else if (!f.received) lag = t("«%@»는 아직 이 맥락을 받지 않았어요", oneLine(tt, 14));
  else if (f.lag != null) lag = t("«%@»가 아는 내용은 %@ 뒤처져 있어요", oneLine(tt, 14), duration(f.lag));
  else lag = t("받은 뒤로 새 내용이 있어요");
  return `<div class="steps">
    <div class="t">«${esc(oneLine(s, 16))}» → «${esc(oneLine(tt, 16))}»</div>
    ${step(t("보내는 쪽 마지막 대화"), d1, null, s1)}${step(t2, d2, n2, s2)}${step(t("받는 쪽이 받은 것"), d3, n3, s3)}
    <div class="lag"><span style="color:${f.done ? "var(--flow)" : "var(--text-2)"}">${icon(f.done ? "checkCircle" : "clock")}</span><span>${esc(lag)}</span></div>
  </div>`;
}

function step(head, detail, note, state) {
  const [ic, color] = {
    done: ["checkCircle", "var(--flow)"], warn: ["warnCircle", "var(--fail)"],
    active: ["circleDotted", "var(--flow-text)"], idle: ["circle", "var(--text-2)"], paused: ["pauseCircle", "var(--text-2)"],
  }[state];
  return `<div class="step"><span class="ic" style="color:${color}">${icon(ic)}</span><div>
    <div class="a">${esc(head)}</div><div class="b">${esc(detail)}</div>
    ${note ? `<div class="n" style="color:${state === "warn" ? "var(--fail)" : state === "paused" ? "var(--text-2)" : "var(--flow-text)"}">${esc(note)}</div>` : ""}</div></div>`;
}

// ── agents ──
function agentList(head, list) {
  const rows = list.slice().reverse().map(a => {
    const st = agentState(a);
    return `<button data-act="agent" data-id="${esc(a.id)}"><span class="agent-dot ${st}"></span><span class="d">${esc(a.description)}</span>
      <span class="k">${esc(kindLabel(a))}</span><span class="w">${esc(ago(a.startedAt))}</span></button>`;
  }).join("");
  return `<div class="sec"><h2>${esc(head)}<span class="sp"></span><span class="muted tnum" style="font-size:11px;font-weight:400">${esc(t("%lld개", list.length))}</span></h2>
    <div class="agent-list">${rows}</div></div>`;
}

function agentHTML(a) {
  const st = agentState(a);
  const children = (S.agents.get(a.sessionID) ?? []).filter(x => x.parentAgent === a.id);
  const parent = a.parentAgent ? agent(a.parentAgent) : null;
  const key = `${a.id}|${a.mtime}`;
  let d = details.get(a.id);
  if (!d || d.key !== key) {
    d = { key, data: d?.data ?? null };
    details.set(a.id, d);
    api("agent_detail", { id: a.id }).then(x => { d.data = x ?? {}; if (S.selection?.id === a.id) renderInspector(); }, () => {});
  }
  const det = d.data;
  const text = (head, body, empty) => `<div class="sec"><h2>${esc(head)}</h2>` +
    (body ? `<div class="text sel">${esc(body)}</div>` : `<div class="muted">${esc(empty)}</div>`) + `</div>`;
  let h = `<div class="insp">
    <div><h1 class="sel">${esc(a.description)}</h1>
      <div class="mono muted" style="font-size:11px;margin-top:4px">${esc(kindLabel(a) + " · " + (a.background ? t("백그라운드") : t("기다리며 실행")))}</div></div>
    <div class="grid">
      ${row(t("상태"), `<span class="agent-dot ${st}"></span>${esc(stateText(st))}`)}
      ${row(t("inspector.model"), `<span class="sel">${esc(a.model ?? "—")}</span>`)}
      ${row(t("시작"), esc(ago(a.startedAt)))}`;
  if (a.startedAt != null && a.lastAt != null && a.lastAt >= a.startedAt) {
    h += row(st === "running" ? t("지금까지") : t("걸린 시간"), esc(duration((st === "running" ? now() : a.lastAt) - a.startedAt)));
  }
  h += row(t("부른 대화"), link(a.sessionID, "node"));
  if (parent) h += row(t("상위 에이전트"), `<button class="lnk" data-act="agent" data-id="${esc(parent.id)}">${esc(parent.description)}</button>`);
  h += `</div>
    <div class="acts"><button type="button" class="btn" data-act="agent-open" data-id="${esc(a.sessionID)}">${esc(t("부른 대화 열기"))}</button>
      <button type="button" class="btn" data-act="agent-log" data-id="${esc(a.id)}"${a.path ? "" : " disabled"}
        title="${esc(isMac ? t("Finder 에서 이 에이전트의 기록(.jsonl)을 보여 줘요") : t("기록 파일 보기"))}">${esc(t("기록 파일 보기"))}</button></div>
    <hr>`;
  h += text(t("받은 지시"), det?.prompt, det ? t("지시를 읽지 못했어요.") : "…");
  h += text(a.finished ? t("보고") : t("마지막 글"), det?.report,
    !det ? "…" : st === "running" ? t("아직 보고 전이에요.") : t("남긴 글이 없어요."));
  if (children.length) h += `<hr>${agentList(t("이 에이전트가 부른 에이전트"), children)}`;
  return h + `</div>`;
}

export { orderedAgents };

/** AgentActions.reveal: the agent's transcript (.jsonl) in the file manager */
export function revealAgentLog(invokeFn, id, notice) {
  const a = agent(id);
  if (a?.path) invokeFn("reveal", { path: a.path }).catch(e => notice?.(String(e)));
}
