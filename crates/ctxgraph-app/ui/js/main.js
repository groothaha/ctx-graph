// Entry: load data from the Rust side, keep it fresh (graph every 2 s, conversation list after each 30 s scan).
import { t, setLang, LANG } from "./i18n.js";
import { env as fmtEnv } from "./fmt.js";
import { S, setSnapshot, setSessions, switchSpace, reveal, spaceName, flow } from "./store.js";
import { mountCanvas, render, fitTexts, fit, step, setZoom, spaceChanged, revealCard, setNotices } from "./canvas.js";
import { mountSidebar, renderSidebar, focusSearch, bindRowKeys } from "./sidebar.js";
import { mountInspector, renderInspector } from "./inspector.js";
import { mountSetup, openSettings, hookNotices, act as setupAct, setupDump } from "./setup.js";
import { mountTerms, renderTerms, openNode, togglePane, spaceChanged as termsSpaceChanged, termsDump, runTestActions } from "./terms.js";

const invoke = window.__TAURI__?.core?.invoke ?? mockInvoke;
let info = {}, lastSnap = "", lastRender = 0, scanning = false, failed = null, notice = null, noticeTimer = 0;

async function mockInvoke(cmd, args) {
  // browser preview (tools/preview): data dumped by `ctxgraph-app --dump`
  window.CTX_MOCK ??= await (await fetch(new URLSearchParams(location.search).get("mock") ?? "mock.json")).json();
  const m = window.CTX_MOCK;
  if (cmd === "preview") return m.previews?.[args.sid] ?? null;
  if (cmd === "agent_detail") return m.agent_details?.[args.id] ?? null;
  if (cmd === "rescan") return 0;
  if (cmd.startsWith("term_") || cmd.startsWith("tabs_")) return mockTerm(m.terms ?? {}, cmd, args);
  return m[cmd];
}

/** preview terminals: mock.terms = {saved: <tabs file>, screens: {id: text}, exits: {id: code},
 *  states: {id: "dormant" | {state, message, pid, busy}}} */
function mockTerm(mt, cmd, args) {
  if (cmd === "tabs_load") return mt.saved ?? null;
  if (cmd === "term_list") return [];
  if (cmd !== "term_open") return null;
  const id = args.req.id, screen = mt.screens?.[id];
  const st = mt.states?.[id];
  if (screen == null) return typeof st === "object" ? st : { state: st ?? "dormant" };
  const msg = (k, bytes) => { const u = new Uint8Array(bytes.length + 1); u[0] = k; u.set(bytes, 1); args.ch.onmessage(u.buffer); };
  setTimeout(() => {
    msg(70, [1]);
    msg(82, new TextEncoder().encode(screen));
    if (mt.exits?.[id] != null) msg(88, [0, 0, 0, mt.exits[id]]);
  }, 30);
  return { state: "running", fresh: true };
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
  if (notice) notices.push(notice);
  notices.push(...S.health);
  if (!info.newer) notices.push(...hookNotices());
  setNotices(notices);
  document.title = `CtxGraph — ${spaceName(S.space)}`;
  renderTerms();
}

function showNotice(text) {
  notice = text;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { notice = null; draw(); }, 6000);
  draw();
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
  if (switchSpace(id)) { spaceChanged(from, id); termsSpaceChanged(); draw(); }
}

function goNode(id) {
  const from = S.space;
  reveal(id);
  if (S.space !== from) { spaceChanged(from, S.space); termsSpaceChanged(); }
  draw();
  revealCard(id);
}

/** Continue a conversation in a terminal tab (the inspector won't cover the graph meanwhile, like the Mac app) */
function openInTerminal(id) {
  if (!window.__TAURI__ && !window.CTX_MOCK?.terms) return showNotice(t("미리보기에서는 터미널을 열 수 없어요"));
  S.selection = null;
  openNode(id);
  draw();
  // the pane may have just taken space from the graph: keep that card in view once the canvas has its new size
  requestAnimationFrame(() => requestAnimationFrame(() => revealCard(id)));
}

async function start() {
  info = await invoke("env");
  setLang(info.lang);
  document.documentElement.lang = LANG;
  fmtEnv.home = info.home ?? "";
  fmtEnv.sep = info.sep ?? "/";
  mountSidebar(document.getElementById("sidebar"), { space: goSpace, reveal: goNode, settings: openSettings });
  mountSetup(invoke, { changed: () => draw(), notice: showNotice });
  // buttons in the start guide and in notices
  document.getElementById("graph").addEventListener("click", e => {
    const b = e.target.closest("#empty [data-act], #notices [data-act]");
    if (b && !b.disabled) setupAct(b);
  });
  bindRowKeys();
  mountCanvas(document.getElementById("graph"), (what, id) => {
    if (what === "reveal") return goNode(id);
    if (what === "open") return openInTerminal(id);
    draw();
  });
  mountInspector(document.getElementById("inspector"), invoke, { changed: draw, reveal: goNode, open: openInTerminal });
  const actions = info.test?.CTXGRAPH_TEST_ACTIONS;
  mountTerms(document.getElementById("terms"), invoke, {
    space: goSpace, notice: showNotice,
    // screen checks run once the saved tabs are back
    restored: () => { if (actions) runTestActions(actions, () => invoke("test_dump", { text: testDump() })); },
  });

  document.addEventListener("keydown", e => {
    // a dialog (Settings) owns the keyboard: Escape closes it, the graph's shortcuts wait
    if (document.querySelector("dialog[open]")) return;
    // in a terminal every key belongs to the program, except ⌘ shortcuts on a Mac
    if (e.target.closest?.(".xterm") && !e.metaKey) return;
    const mod = e.metaKey || e.ctrlKey, typing = e.target.closest?.("input, textarea");
    if (mod && !e.shiftKey && e.key.toLowerCase() === "j") { e.preventDefault(); togglePane(); return; }
    if (mod && e.key === ",") { e.preventDefault(); openSettings(); return; }
    if (mod && e.key === "Enter" && S.selection?.kind === "node") { e.preventDefault(); openInTerminal(S.selection.id); return; }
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
  if (info.test_dump && !actions) setTimeout(() => invoke("test_dump", { text: testDump() }), 1500);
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
// screen checks run in a hidden window: page errors go into the dump instead of vanishing
const pageErrors = [];
addEventListener("error", e => pageErrors.push(`${e.message} (${e.filename?.split("/").pop()}:${e.lineno})`));
addEventListener("unhandledrejection", e => pageErrors.push(`unhandled: ${e.reason?.stack ?? e.reason}`));

function testDump() {
  const q = s => document.querySelectorAll(s).length;
  return JSON.stringify({
    errors: pageErrors,
    title: document.title, size: [innerWidth, innerHeight], webkit: navigator.userAgent,
    sidebar: document.getElementById("sidebar").innerText,
    cards: [...document.querySelectorAll(".card")].map(c => c.innerText),
    ghosts: [...document.querySelectorAll(".ghost")].map(c => c.innerText),
    tags: [...document.querySelectorAll(".tag")].map(c => c.innerText),
    paths: q("#links path") + q("#ghost-links path"), pins: q("#pins rect"),
    notices: [...document.querySelectorAll(".notice")].map(c => c.innerText),
    zoom: document.querySelector("#zoom .z").innerText,
    transform: document.getElementById("world").style.transform,
    terms: (() => { try { return termsDump(); } catch (e) { return `termsDump failed: ${e.stack ?? e}`; } })(),
    pane: !document.getElementById("terms").hidden,
    onboarding: document.getElementById("empty").hidden ? null : document.getElementById("empty").innerText,
    setup: setupDump(),
  }, null, 1);
}

start().catch(e => {
  document.body.innerHTML = `<pre style="padding:20px;white-space:pre-wrap">${String(e?.stack ?? e).replace(/</g, "&lt;")}</pre>`;
});
