// Entry: load data from the Rust side, keep it fresh (graph every 2 s, conversation list after each 30 s scan).
import { t, setLang, LANG } from "./i18n.js";
import { env as fmtEnv } from "./fmt.js";
import { S, setSnapshot, setSessions, switchSpace, reveal, spaceName, flow } from "./store.js";
import { mountCanvas, render, fitTexts, fit, step, setZoom, spaceChanged, revealCard, setNotices } from "./canvas.js";
import { mountSidebar, renderSidebar, focusSearch, bindRowKeys } from "./sidebar.js";
import { mountInspector, renderInspector } from "./inspector.js";

const invoke = window.__TAURI__?.core?.invoke ?? mockInvoke;
let info = {}, lastSnap = "", lastRender = 0, scanning = false, failed = null;

async function mockInvoke(cmd, args) {
  // browser preview (tools/preview): data dumped by `ctxgraph-app --dump`
  window.CTX_MOCK ??= await (await fetch(new URLSearchParams(location.search).get("mock") ?? "mock.json")).json();
  const m = window.CTX_MOCK;
  if (cmd === "preview") return m.previews?.[args.sid] ?? null;
  if (cmd === "agent_detail") return m.agent_details?.[args.id] ?? null;
  if (cmd === "rescan") return 0;
  return m[cmd];
}

function draw() {
  lastRender = Date.now();
  render();
  fitTexts();
  renderSidebar(scanning);
  renderInspector();
  const notices = [];
  if (info.newer) notices.push(t("이 데이터는 더 새 CtxGraph 가 만든 형식이에요 (v%lld) — 앱을 업데이트해 주세요. 그동안은 보기만 하고 고치지 않아요.", info.newer));
  if (failed) notices.push(failed);
  notices.push(...S.health);
  setNotices(notices);
  document.title = `CtxGraph — ${spaceName(S.space)}`;
}

async function poll() {
  try {
    const snap = await invoke("snapshot");
    failed = null;
    const { now: _, ...rest } = snap;
    const key = JSON.stringify(rest);
    const ticking = S.visibleLinks.some(l => flow(l)?.stage === "scheduled");
    if (key !== lastSnap) { lastSnap = key; setSnapshot(snap); draw(); }
    else if (ticking || Date.now() - lastRender > 30_000) draw();
  } catch (e) {
    failed = t("그래프를 읽지 못했어요: %@", String(e));
    draw();
  }
}

async function loadSessions() {
  try { setSessions(await invoke("sessions")); } catch { /* keep the old list */ }
}

async function rescan() {
  if (scanning) return;
  scanning = true;
  renderSidebar(true);
  try { await invoke("rescan"); } catch { /* a failed scan leaves the old list */ }
  scanning = false;
  await loadSessions();
  draw();
}

function goSpace(id) {
  const from = S.space;
  if (switchSpace(id)) { spaceChanged(from, id); draw(); }
}

function goNode(id) {
  const from = S.space;
  reveal(id);
  if (S.space !== from) spaceChanged(from, S.space);
  draw();
  revealCard(id);
}

async function start() {
  info = await invoke("env");
  setLang(info.lang);
  document.documentElement.lang = LANG;
  fmtEnv.home = info.home ?? "";
  fmtEnv.sep = info.sep ?? "/";
  mountSidebar(document.getElementById("sidebar"), { space: goSpace, reveal: goNode });
  bindRowKeys();
  mountCanvas(document.getElementById("graph"), (what, id) => {
    if (what === "reveal") return goNode(id);
    draw();
  });
  mountInspector(document.getElementById("inspector"), invoke, { changed: draw, reveal: goNode });

  document.addEventListener("keydown", e => {
    const mod = e.metaKey || e.ctrlKey, typing = e.target.closest?.("input, textarea");
    if (e.key === "Escape" && !typing && S.selection) { S.selection = null; draw(); return; }
    if (mod && e.key.toLowerCase() === "f") { e.preventDefault(); focusSearch(); return; }
    if (mod && e.altKey && e.code === "Digit0") { e.preventDefault(); fit(); return; }
    if (mod && e.altKey && e.code === "Digit1") { e.preventDefault(); setZoom(1); return; }
    if (mod && e.altKey && (e.code === "Equal" || e.code === "Minus")) { e.preventDefault(); step(e.code === "Equal" ? 1 : -1); return; }
    if (mod && !e.altKey && /^Digit[1-9]$/.test(e.code)) {
      const sp = S.spaces[Number(e.code.slice(5)) - 1];
      if (sp) { e.preventDefault(); goSpace(sp.id); }
    }
    if (e.key === "r" && mod && !e.shiftKey) { e.preventDefault(); rescan(); }
  });

  await loadSessions();
  await poll();
  applyTestSwitches(info.test ?? {});
  if (info.test_dump) setTimeout(() => invoke("test_dump", { text: testDump() }), 1500);
  rescan();
  setInterval(poll, 2000);
  setInterval(rescan, 30_000);
}

/** CTXGRAPH_SELECT=<id prefix>, CTXGRAPH_SELECT_EDGE=<src>,<dst>, CTXGRAPH_SELECT_AGENT=<prefix>, CTXGRAPH_EXPAND_AGENTS=1 */
function applyTestSwitches(env) {
  const n = env.CTXGRAPH_SELECT && S.nodes.find(n => n.id.startsWith(env.CTXGRAPH_SELECT));
  if (n) S.selection = { kind: "node", id: n.id };
  const [a, b] = (env.CTXGRAPH_SELECT_EDGE ?? "").split(",");
  const l = b && S.links.find(l => l.src.startsWith(a) && l.dst.startsWith(b));
  if (l) S.selection = { kind: "edge", id: l.id };
  if (env.CTXGRAPH_EXPAND_AGENTS === "1") for (const k of S.agents.keys()) S.expandedAgents.add(k);
  const ag = env.CTXGRAPH_SELECT_AGENT && [...S.agents.values()].flat().find(x => x.id.startsWith(env.CTXGRAPH_SELECT_AGENT));
  if (ag) S.selection = { kind: "agent", id: ag.id };
  if (Object.keys(env).length) draw();
}

/** what the window shows, as text + counts (CTXGRAPH_TEST_DUMP screen check) */
function testDump() {
  const q = s => document.querySelectorAll(s).length;
  return JSON.stringify({
    title: document.title, size: [innerWidth, innerHeight], webkit: navigator.userAgent,
    sidebar: document.getElementById("sidebar").innerText,
    cards: [...document.querySelectorAll(".card")].map(c => c.innerText),
    ghosts: [...document.querySelectorAll(".ghost")].map(c => c.innerText),
    tags: [...document.querySelectorAll(".tag")].map(c => c.innerText),
    paths: q("#links path") + q("#ghost-links path"), pins: q("#pins rect"),
    notices: [...document.querySelectorAll(".notice")].map(c => c.innerText),
    zoom: document.querySelector("#zoom .z").innerText,
    transform: document.getElementById("world").style.transform,
  }, null, 1);
}

start().catch(e => {
  document.body.innerHTML = `<pre style="padding:20px;white-space:pre-wrap">${String(e?.stack ?? e).replace(/</g, "&lt;")}</pre>`;
});
