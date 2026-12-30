// InspectorPanel (read-only): node, link (context flow) and agent details, floating over the graph.
import { t } from "./i18n.js";
import { ago, esc, shortPath, oneLine, time, duration, num, now } from "./fmt.js";
import { icon } from "./icons.js";
import {
  S, node, session, title, sources, targets, otherSpaceName, spaceName, flow, linkId, pair, agent, agentState,
  kindLabel, scope, placeTitle, isBusy,
} from "./store.js";
import { orderedAgents, stateText } from "./canvas.js";
import { hasTab } from "./terms.js";

let el = null, api = null, actions = {};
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
  el.hidden = false;
  el.dataset.sel = `${sel.kind}:${sel.id}`;
  el.innerHTML = `<button class="close" data-act="close" aria-label="${esc(t("닫기"))}" title="${esc(t("닫기 (esc)"))}">${icon("close")}</button>${h}`;
  el.scrollTop = same ? keep : 0;
}

/** cut in the middle like the Mac app (".truncationMode(.middle)"): d0a1b2c3-0000-…00-000000000003 */
const middle = (s, n) => (s.length <= n ? s : s.slice(0, Math.ceil((n - 1) / 2)) + "…" + s.slice(s.length - Math.floor((n - 1) / 2)));
const row = (k, v, cls = "") => `<div class="k">${esc(k)}</div><div class="v ${cls}">${v}</div>`;
const liveText = s => (s === "busy" ? t("작업 중") : s != null ? t("열려 있음 (대기)") : t("닫혀 있음"));
const dot = s => `<span class="agent-dot ${s === "busy" ? "running" : ""}" style="${s === "busy" ? "" : s != null ? "border:1.2px solid var(--text-2)" : ""}"></span>`;
const link = (id, act = "reveal") => `<button class="lnk" data-act="${act}" data-id="${esc(id)}">${esc(title(id))}</button>`;

function nodeHTML(n) {
  const s = session(n.id);
  const incoming = sources(n.id), outgoing = targets(n.id);
  const model = S.snap?.models?.find(m => m.id === n.modelID)?.name ?? t("Claude (구독 · 기본 모델)");
  let h = `<div class="insp">
    <div><h1 class="sel">${esc(title(n.id))}</h1></div>
    <div class="grid">
      ${row(t("inspector.folder"), `<span class="sel">${esc(shortPath(n.cwd ?? s?.cwd))}</span>`)}
      ${row(t("마지막 활동"), esc(`${ago(s?.mtime)} · ${t("%lld턴", s?.n_prompts ?? 0)}`))}
      ${row(t("상태"), `${dot(s?.live_status)}${esc(liveText(s?.live_status))}`)}
      ${row(t("inspector.model"), esc(model))}
      ${row(t("inspector.workspace"), esc(n.spaces.map(spaceName).join(", ")))}
      ${row(t("세션"), `<span class="mono sel" style="font-size:11px" title="${esc(n.id)}">${esc(middle(n.id, 30))}</span>`, "trunc")}
    </div>
    <div class="acts"><button type="button" class="btn" data-act="term" data-id="${esc(n.id)}"
      title="${esc(t("오른쪽 터미널에서 이 대화를 이어서 써요 (노드 더블클릭, ⌘↩)"))}">${esc(hasTab(n.id) ? t("터미널 탭으로 가기") : t("터미널에서 열기"))}</button></div>
    <hr>
    ${linkList(t("받는 맥락"), "arrowDownLeft", t("이 대화로 들어오는 맥락이 없어요."), incoming)}
    ${linkList(t("보내는 곳"), "arrowUpRight", t("이 대화의 맥락을 받는 곳이 없어요."), outgoing)}`;
  if (incoming.length) h += previewHTML(n);
  const agents = S.agents.get(n.id);
  if (agents?.length) h += `<hr>${agentList(t("부른 에이전트"), agents)}`;
  if (S.settings.experimental === "1" || n.writeLimited || n.writeStrict) h += `<hr>${scopeHTML(n)}`;
  h += `<hr><div class="sec"><h2>${esc(t("요약"))}</h2>${summaryStatus(n)}`;
  if (n.summaryError) h += `<div class="err sel">${esc(n.summaryError)}</div>`;
  if (n.delta) h += `<div class="delta"><div class="h">${esc(t("최근 변경"))}</div><div class="text sel">${esc(n.delta)}</div></div>`;
  h += n.summary ? `<div class="text sel">${esc(n.summary)}</div>`
    : `<div class="muted">${esc(t("아직 요약이 없어요. 이 대화의 맥락을 다른 대화로 보내면 자동으로 만들어져요."))}</div>`;
  h += `</div></div>`;
  return h;
}

function linkList(head, sym, empty, ids) {
  let h = `<div class="sec"><h2>${icon(sym)}${esc(head)}</h2>`;
  if (!ids.length) h += `<div class="muted">${esc(empty)}</div>`;
  for (const m of ids) {
    const sp = otherSpaceName(m);
    h += `<div class="row">${link(m)}${sp ? `<span class="pill" title="${esc(t("다른 작업 공간 «%@» 의 대화 — 누르면 그 공간으로 가요", sp))}">${esc(sp)}</span>` : ""}</div>`;
  }
  return h + `</div>`;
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

function scopeHTML(n) {
  const chosen = S.nodePlaces.get(n.id) ?? new Set();
  let h = `<div class="sec"><h2>${icon("folder")}${esc(t("작업 폴더"))}</h2>
    <div class="muted">${esc(n.writeLimited ? t("고른 폴더에 모으기") : t("정하지 않음"))}</div>`;
  if (n.writeLimited) {
    const list = S.places.filter(p => chosen.has(p.id));
    for (const p of list) {
      h += `<div><div>${esc(placeTitle(p))}</div><div class="mono" style="font-size:10px;color:${p.exists ? "var(--text-2)" : "var(--fail)"}">${esc(shortPath(p.path) + (p.exists ? "" : t(" (없음)")))}</div></div>`;
    }
    if (!list.length) h += `<div class="err">${esc(t("폴더를 하나 이상 골라 주세요. 지금은 이 대화가 파일을 만들 곳이 없어요."))}</div>`;
    if (n.writeStrict) h += `<div class="muted">✓ ${esc(t("셸 명령도 엄격하게 막기"))}</div>`;
  }
  return h + `</div>`;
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
  const sheet = document.createElement("div");
  sheet.id = "sheet";
  sheet.innerHTML = `<div class="box" role="dialog" aria-modal="true">
    <div class="head"><b>${esc(t("«%@» 다음 메시지에 들어갈 맥락", oneLine(title(sid), 30)))}</b>
      <button class="btn" data-copy>${esc(t("복사"))}</button><button class="btn" data-close>${esc(t("닫기"))}</button></div>
    <pre></pre>
    <div class="foot">${esc(t("메시지를 보내면 Claude 에게 '추가 맥락'으로 같이 들어가요 (대화 화면에는 안 보여요). 미리보기는 아무것도 기록하지 않아요."))}</div></div>`;
  sheet.querySelector("pre").textContent = d.text;
  const close = () => { sheet.remove(); document.removeEventListener("keydown", key); };
  const key = e => { if (e.key === "Escape") { e.stopPropagation(); close(); } };
  sheet.addEventListener("click", e => {
    if (e.target === sheet || e.target.closest("[data-close]")) close();
    if (e.target.closest("[data-copy]")) navigator.clipboard?.writeText(d.text);
  });
  document.addEventListener("keydown", key);
  document.body.appendChild(sheet);
  sheet.querySelector("[data-close]").focus();
}

// ── a link: who sends, who receives, where the context is ──
function edgeHTML(l) {
  const p = pair(l.src, l.dst);
  const a = title(p.a), b = title(p.b);
  const tail = t("메시지를 보낼 때마다 최신 요약이 들어가요 (처음엔 전체, 그 뒤엔 바뀐 부분만).");
  const explain = p.ab && p.ba ? t("두 대화가 서로의 맥락을 받아요. %@", tail)
    : p.ab ? t("«%@» 에서 «%@» 의 맥락을 받아요. %@", b, a, tail) : t("«%@» 에서 «%@» 의 맥락을 받아요. %@", a, b, tail);
  const dir = p.ab && p.ba ? t("양방향 (서로 공유)") : p.ab ? `${oneLine(a, 18)} → ${oneLine(b, 18)}` : `${oneLine(b, 18)} → ${oneLine(a, 18)}`;
  const reversed = S.links.find(x => x.src === l.dst && x.dst === l.src);
  return `<div class="insp" style="gap:14px">
    <h2 style="font-size:13px">${esc(t("맥락 흐름"))}</h2>
    <div class="sec" style="gap:4px">${link(l.src)}<span style="color:var(--accent);padding-left:2px" aria-label="${esc(t("맥락이 아래로 흐름"))}">${icon("arrowDown")}</span>${link(l.dst)}</div>
    <div class="row" style="font-size:12px"><span class="muted">${esc(t("방향"))}</span><span>${esc(dir)}</span></div>
    <div class="muted" style="font-size:12px">${esc(explain)}</div>
    <div class="sec"><div style="font-size:12px;font-weight:600">${esc(t("전달 상태"))}</div>${flowSteps(l)}${reversed ? flowSteps(reversed) : ""}</div>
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
  const n3 = f.stage === "ready" ? f.stageText(at) : null;
  const s3 = f.done ? "done" : f.stage === "ready" ? "active" : "idle";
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
    active: ["circleDotted", "var(--flow-text)"], idle: ["circle", "var(--text-2)"],
  }[state];
  return `<div class="step"><span class="ic" style="color:${color}">${icon(ic)}</span><div>
    <div class="a">${esc(head)}</div><div class="b">${esc(detail)}</div>
    ${note ? `<div class="n" style="color:${state === "warn" ? "var(--fail)" : "var(--flow-text)"}">${esc(note)}</div>` : ""}</div></div>`;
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
  h += `</div><hr>`;
  h += text(t("받은 지시"), det?.prompt, det ? t("지시를 읽지 못했어요.") : "…");
  h += text(a.finished ? t("보고") : t("마지막 글"), det?.report,
    !det ? "…" : st === "running" ? t("아직 보고 전이에요.") : t("남긴 글이 없어요."));
  if (children.length) h += `<hr>${agentList(t("이 에이전트가 부른 에이전트"), children)}`;
  return h + `</div>`;
}

export { orderedAgents };
