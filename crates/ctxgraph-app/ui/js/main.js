// Entry: load data from the Rust side, keep it fresh (graph every 2 s, conversation list after each 30 s scan).
import { t, setLang, LANG } from "./i18n.js";
import { env as fmtEnv, ago, esc } from "./fmt.js";
import { S, setSnapshot, setSessions, switchSpace, reveal, spaceName, flow, title, sessionTitle, otherSpaceName, isHere,
         MOTION, simulateArrival, linkId } from "./store.js";
import { mountCanvas, render, fitTexts, fit, step, setZoom, spaceChanged, revealCard, setNotices, dragging, menuPoint, vp,
         playArrivals, announce, peekText, hoverLine, motionDump, allInView } from "./canvas.js";
import { mountSidebar, renderSidebar, focusSearch, bindRowKeys } from "./sidebar.js";
import { mountInspector, renderInspector } from "./inspector.js";
import { mountSetup, hookNotices, act as setupAct, setupDump } from "./setup.js";
import { mountUpdates, updateNotices, updateDump, upd } from "./update.js";
import { mountSettings, openSettings, settingsChanged, settingsOpen, prefsView, termSize, setTermSize, reloadPrefsInfo } from "./settings.js";
import { mountTerms, renderTerms, openNode, openNew, togglePane, spaceChanged as termsSpaceChanged, termsDump, runTestActions,
         moveTabs, mergeSpace, tabsIn, hasTab, applyTermFont, termFontDump, termMarks, testTabMenu, barText } from "./terms.js";
import { mountMenus } from "./menu.js";
import * as E from "./edits.js";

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
  notices.push(...updateNotices());
  setNotices(notices);
  document.title = `CtxGraph — ${spaceName(S.space)}`;
  renderTerms();
  applyTermFont();
  settingsChanged();
}

/** text, or {text, act, label} with a button (undo); gone after ms */
function showNotice(text, ms = 6000) {
  notice = text;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { notice = null; draw(); }, ms);
  draw();
}

async function poll() {
  if (dragging()) return;          // a card being dragged would jump back to its saved spot
  try {
    const snap = await invoke("snapshot");
    failed = null;
    const { now: _, ...rest } = snap;
    const key = JSON.stringify(rest);
    const ticking = S.visibleLinks.some(l => flow(l)?.stage === "scheduled");
    if (key !== lastSnap) {
      lastSnap = key;
      const fresh = setSnapshot(snap);
      draw();
      if (fresh.length) arrived(fresh);
      sayFailures();
    }
    else if (ticking || Date.now() - lastRender > 30_000) draw();
  } catch (e) {
    failed = t("그래프를 읽지 못했어요: %@", String(e));
    draw();
  }
}

/** a sender's summary just failed: say so to a screen reader too (the line turns red, the inspector says why).
 *  Failures already there when the app starts are on screen, not news */
let failing = null;
function sayFailures() {
  const now = new Set(S.allNodes.filter(n => n.summaryError != null && S.links.some(l => l.src === n.id)).map(n => n.id));
  const fresh = failing ? [...now].filter(id => !failing.has(id)) : [];
  failing = now;
  if (fresh.length) announce(fresh.map(id => t("«%@» 요약을 만들지 못했어요 — 이유는 인스펙터에 있어요", title(id))).join(" "));
}

/** context just went into these links: the wave and the pin on the graph, "v3 arrived" over the terminal, one sentence
 *  for a screen reader; redrawn when the wave reaches the pin and when the glow ends */
const arrivalsSeen = [];
function arrived(fresh) {
  playArrivals(fresh);
  const said = fresh.map(({ id, version }) => {
    const l = S.links.find(x => x.id === id);
    return l ? t("«%@» v%lld 가 «%@» 에 들어갔어요", title(l.src), version, title(l.dst)) : null;
  }).filter(Boolean);
  if (said.length) announce(said.join(" "));
  for (const f of fresh) arrivalsSeen.push(`${f.id.split(">").map(x => x.slice(-4)).join(">")} v${f.version}`);
  setTimeout(draw, MOTION.sweep * 1000 + 30);
  setTimeout(draw, MOTION.life * 1000 + 60);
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

/** the workspace shown is saved (current_space), so the next start and the Mac app open it too */
function saveSpace() {
  if (!info.newer && window.__TAURI__) invoke("edit", { ops: [{ op: "space.current", id: S.space }] }).catch(() => {});
}

function goSpace(id) {
  const from = S.space;
  if (switchSpace(id)) { saveSpace(); spaceChanged(from, id); termsSpaceChanged(); draw(); }
}

function goNode(id) {
  const from = S.space;
  reveal(id);
  if (S.space !== from) { saveSpace(); spaceChanged(from, S.space); termsSpaceChanged(); }
  draw();
  revealCard(id);
}

const canTerm = () => window.__TAURI__ || window.CTX_MOCK?.terms;

/** Continue a conversation in a terminal tab (the inspector won't cover the graph meanwhile, like the Mac app) */
function openInTerminal(id, model) {
  if (!canTerm()) return showNotice(t("미리보기에서는 터미널을 열 수 없어요"));
  S.selection = null;
  openNode(id, model);
  draw();
  // the pane may have just taken space from the graph: keep that card in view once the canvas has its new size
  requestAnimationFrame(() => requestAnimationFrame(() => revealCard(id)));
}

/** the conversation list over the graph, when the window is too narrow for it beside the terminals */
function side(open) {
  const app = document.getElementById("app"), was = app.classList.contains("side-open");
  const now = open ?? !was;
  if (now === was) return;
  app.classList.toggle("side-open", now);
  document.querySelector("[data-side]")?.setAttribute("aria-expanded", String(now));
  if (now) document.querySelector("#sidebar input")?.focus();
}

/** a new conversation (⌘T, menus): its card first, then Claude Code in a tab */
async function newConversation(o = {}) {
  if (!canTerm()) return showNotice(t("미리보기에서는 터미널을 열 수 없어요"));
  if (info.newer) return showNotice(t("이 데이터는 더 새 CtxGraph 가 만든 형식이라 고치지 않아요"));
  await openNew(o);
  draw();
}

/** "find a conversation to add here" (AddConversationSheet) */
function openAddSheet(at) {
  let d = document.getElementById("add-sheet");
  if (!d) {
    d = document.createElement("dialog");
    d.id = "add-sheet";
    d.setAttribute("aria-labelledby", "add-title");
    document.body.append(d);
    d.addEventListener("click", e => {
      const b = e.target.closest("[data-pick]");
      if (b) { d.close(); E.addNode(b.dataset.pick, d.at); }
      else if (e.target.closest('[data-act="cancel"]')) d.close();
    });
    d.addEventListener("input", () => fill());
    d.addEventListener("keydown", e => {
      if (e.key === "Enter" && e.target.matches("input")) { e.preventDefault(); d.querySelector("[data-pick]")?.click(); }
    });
  }
  const fill = () => {
    const q = d.querySelector("input").value.trim().toLowerCase();
    const list = (q ? S.sessions.filter(s => [title(s.session_id), sessionTitle(s), s.first_prompt ?? "", s.last_prompt ?? "", s.cwd ?? ""]
      .some(v => v.toLowerCase().includes(q)) || s.session_id.startsWith(q)) : S.sessions).slice(0, 200);
    d.querySelector(".plist").innerHTML = list.map(s => {
      const id = s.session_id, sp = otherSpaceName(id);
      const meta = [ago(s.mtime), ...(sp ? [`«${sp}»`] : []), ...(isHere(id) ? [t("이 공간 그래프에 있음")] : [])].join(" · ");
      return `<button type="button" class="pick" data-pick="${esc(id)}"><span class="t">${esc(title(id))}</span><span class="m">${esc(meta)}</span></button>`;
    }).join("") || `<div class="none">${esc(t("맞는 대화가 없어요"))}</div>`;
  };
  d.at = at;
  d.innerHTML = `<h2 id="add-title">${esc(t("여기에 대화 추가"))}</h2>
    <input type="search" placeholder="${esc(t("제목·내용·폴더 검색 (Return = 맨 위 대화)"))}" aria-label="${esc(t("제목·내용·폴더 검색"))}" spellcheck="false" autocomplete="off">
    <div class="plist"></div>
    <div class="foot"><span>${esc(t("이미 그래프에 있는 대화를 고르면 이 자리로 옮겨요"))}</span><button type="button" class="btn" data-act="cancel">${esc(t("취소"))}</button></div>`;
  fill();
  d.showModal();
  d.querySelector("input").focus();
}

async function start() {
  info = await invoke("env");
  MOTION.slow = Number(info.test?.CTXGRAPH_SLOWMO) || 1;
  setLang(info.lang);
  document.documentElement.lang = LANG;
  fmtEnv.home = info.home ?? "";
  fmtEnv.sep = info.sep ?? "/";
  // in a narrow window the list is a drawer over the graph: anything chosen in it closes it
  const closing = f => (...x) => { side(false); return f(...x); };
  mountSidebar(document.getElementById("sidebar"), { space: closing(goSpace), reveal: closing(goNode), settings: closing(openSettings),
                                                     newConversation: closing(newConversation) });
  mountMenus(invoke);
  E.mountEdits(invoke, {
    refresh: poll, notice: showNotice, changed: draw, space: goSpace, reveal: goNode, fit,
    open: openInTerminal, openNew: newConversation, findToAdd: openAddSheet, hasTab, tabsIn,
    moveTabs: (ids, target, done) => moveTabs(done, target), mergeTabs: mergeSpace,
  });
  mountSetup(invoke, { changed: () => draw(), notice: showNotice });
  mountSettings(invoke, { notice: showNotice, refresh: poll });
  mountUpdates(invoke, info, { changed: () => draw(), notice: showNotice });
  // buttons in the start guide and in notices
  document.getElementById("graph").addEventListener("click", e => {
    if (e.target.closest("[data-side]")) { side(); return; }
    const b = e.target.closest("#empty [data-act], #notices [data-act], #hint [data-act]");
    if (b?.dataset.act === "undo") { notice = null; E.undo(); return; }
    if (b?.dataset.act === "hint-off") { E.hideHint(); return; }
    if (b && !b.disabled) setupAct(b);
  });
  bindRowKeys();
  mountCanvas(document.getElementById("graph"), (what, id) => {
    if (what === "reveal") return goNode(id);
    if (what === "open") return openInTerminal(id);
    draw();
  });
  mountInspector(document.getElementById("inspector"), invoke, { changed: draw, reveal: goNode, open: openInTerminal,
                                                                settings: openSettings, notice: showNotice });
  const actions = info.test?.CTXGRAPH_TEST_ACTIONS;
  mountTerms(document.getElementById("terms"), invoke, {
    space: goSpace, notice: showNotice, confirm: E.confirmBox, step: testStep, reveal: goNode,
    selectEdge: id => { if (!S.links.some(l => l.id === id)) return; S.selection = { kind: "edge", id }; draw(); },
    sleepCheck: info.test?.CTXGRAPH_SLEEP_CHECK,
    // a new conversation's card comes first, linked from where it was started
    pending: async (id, cwd, linkTo, at) => { await E.addPendingNode(id, cwd, linkTo, at); if (linkTo) await E.link(linkTo, id, false); },
    // screen checks run once the saved tabs are back
    restored: () => { if (actions) runTestActions(actions, () => invoke("test_dump", { text: testDump() })); },
  });

  document.addEventListener("pointerdown", e => {
    if (document.getElementById("app").classList.contains("side-open") && !e.target.closest?.("#sidebar, [data-side]")) side(false);
  }, true);
  document.addEventListener("keydown", e => {
    if (e.key === "Escape" && document.getElementById("app").classList.contains("side-open")) {
      side(false);
      document.querySelector("[data-side]")?.focus();
      return;
    }
    // a dialog (Settings) owns the keyboard: Escape closes it, the graph's shortcuts wait
    if (document.querySelector("dialog[open]")) return;
    // terminal text size: ⌘= ⌘− ⌘0 (Ctrl elsewhere, where the terminal hands these keys on); graph zoom adds ⌥
    const size = { Equal: 1, NumpadAdd: 1, Minus: -1, NumpadSubtract: -1, Digit0: 0, Numpad0: 0 }[e.code];
    if (size !== undefined && (isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) && !e.altKey) {
      e.preventDefault(); setTermSize(size === 0 ? 13 : termSize() + size); return;
    }
    // in a terminal every key belongs to the program, except ⌘ shortcuts on a Mac
    if (e.target.closest?.(".xterm") && !e.metaKey) return;
    const mod = e.metaKey || e.ctrlKey, typing = e.target.closest?.("input, textarea");
    if (mod && !e.shiftKey && e.key.toLowerCase() === "j") { e.preventDefault(); side(false); togglePane(); return; }
    if (mod && e.key === ",") { e.preventDefault(); openSettings(); return; }
    if (mod && e.key === "Enter" && S.selection?.kind === "node") { e.preventDefault(); openInTerminal(S.selection.id); return; }
    if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "t") { e.preventDefault(); newConversation(); return; }
    if (mod && e.shiftKey && !e.altKey && e.key.toLowerCase() === "n") { e.preventDefault(); E.createSpaceAsk(); return; }
    // undo the last removal (not while typing: fields and the terminal keep their own ⌘Z / Ctrl+Z)
    if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "z" && !typing && E.canUndo()) {
      e.preventDefault(); notice = null; E.undo(); return;
    }
    // delete the selected card or arrow: ⌘⌫ on a Mac (Graph menu), Delete elsewhere
    if (!typing && S.selection && ((isMac && e.metaKey && e.key === "Backspace") || (!isMac && e.key === "Delete"))) {
      e.preventDefault(); E.deleteSelection(); return;
    }
    // next / previous workspace: ⌃⌘↓ ⌃⌘↑ on a Mac, Ctrl+PageDown / PageUp elsewhere
    if (isMac ? e.ctrlKey && e.metaKey && (e.key === "ArrowDown" || e.key === "ArrowUp")
              : e.ctrlKey && !e.shiftKey && (e.key === "PageDown" || e.key === "PageUp")) {
      e.preventDefault(); E.cycleSpace(e.key === "ArrowDown" || e.key === "PageDown" ? 1 : -1); return;
    }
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

const isMac = navigator.platform.startsWith("Mac");

// ── screen checks: editing steps (CTXGRAPH_TEST_ACTIONS, run by terms.js) ──
// The same names as the Mac app's test actions where it has them, so one sequence drives both apps
// (tools/edit_parity.sh compares the database rows afterwards).
const findID = p => (p.startsWith("#") ? S.sessions[Number(p.slice(1))]?.session_id
  : S.allNodes.find(n => n.id.startsWith(p))?.id ?? S.sessions.find(s => s.session_id.startsWith(p))?.session_id);
const spaceID = name => S.spaces.find(s => s.name === name)?.id ?? (/^\d+$/.test(name) ? S.spaces[Number(name)]?.id : null);
const nums = a => a.map(Number);

/** where a world point is in the window (for pointer gestures) */
function clientAt(p) {
  const r = document.getElementById("graph").getBoundingClientRect();
  return { x: r.left + vp.pan.x + p.x * vp.zoom, y: r.top + vp.pan.y + p.y * vp.zoom };
}

/** a pointer drag as real events: down on `from` (element), moves, up at `to` (client point) */
async function gesture(fromEl, to, start) {
  const r = fromEl.getBoundingClientRect(), a = start ?? { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  const ev = (type, p, target) => target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, composed: true,
    clientX: p.x, clientY: p.y, button: 0, buttons: type === "pointerup" ? 0 : 1, pointerId: 7, isPrimary: true, pointerType: "mouse" }));
  ev("pointerdown", a, fromEl);
  const target = document.getElementById("graph").contains(fromEl) ? document.getElementById("graph") : document;
  for (let k = 1; k <= 8; k++) {
    ev("pointermove", { x: a.x + (to.x - a.x) * k / 8, y: a.y + (to.y - a.y) * k / 8 }, target);
    await new Promise(r => requestAnimationFrame(r));
  }
  ev("pointerup", to, target);
}

/** a listed folder by the path a step gave (stored paths are standardized: macOS drops a leading /private) */
const placeAt = path => S.places.find(p => p.path === path || path.endsWith(p.path) && path.slice(0, -p.path.length) === "/private");

async function testStep(cmd, arg) {
  const a = arg.split("|");
  const at = () => ({ x: Number(a[1]), y: Number(a[2]) });
  switch (cmd) {
    // update:wait — while an update downloads and installs (the app restarts when it's done)
    case "update": while (arg === "wait" && upd.busy) await new Promise(r => setTimeout(r, 200)); return true;
    case "newspace": { const id = await E.createSpaceNamed(arg); return !!id; }
    case "space": { const id = spaceID(arg); if (id) goSpace(id); return true; }
    case "renamespace": return E.renameSpace(spaceID(a[0]), a[1]);
    case "movespace": return E.moveSpaceBy(spaceID(a[0]), Number(a[1]));
    case "delspace": return E.deleteSpaceNow(spaceID(arg));
    case "add": return E.addNode(findID(arg));
    case "addat": return E.addNode(findID(a[0]), at());
    case "addto": return E.addNodesToSpace([findID(a[0])], spaceID(a[1]));
    case "position": return E.moveCard(findID(a[0]), at());
    case "movenode": return E.moveNodes([findID(a[0])], spaceID(a[1]));
    case "alsoshow": return E.setShown(findID(a[0]), spaceID(a[1]), true);
    case "unplace": return E.setShown(findID(a[0]), spaceID(a[1]), false);
    case "removenode": return E.removeNode(findID(arg));
    case "undo": return E.undo();
    case "link": return E.link(findID(a[0]), findID(a[1]));
    case "unlink": return E.unlink(findID(a[0]), findID(a[1]));
    case "dir": return E.setDirection(findID(a[0]), findID(a[1]), a[2]);
    case "label": return E.setLabel(findID(a[0]), a[1]);
    case "pending": return E.addPendingNode(a[0], a[1], a[2] ? findID(a[2]) : null);
    case "menu": {
      if (arg.startsWith("tab:")) { const [head, ...path] = arg.split("|"); return testTabMenu(head.slice(4), path); }
      return E.testMenu(arg);
    }
    case "dialog": E.testDialog?.set(arg); E.testDialog?.ok(); return true;
    case "dialog!": E.testDialog?.el.close(); return true;
    case "select": { const id = findID(arg); S.selection = id ? { kind: "node", id } : null; draw(); return true; }
    case "hover": { const l = S.links.find(x => x.src.startsWith(a[0]) && x.dst.startsWith(a[1])); return !!l && hoverLine(l.id); }
    case "arrive": {   // arrive:<src>|<dst>|<version> — as if context had just gone in (preview and screen shots)
      const l = S.links.find(x => x.src.startsWith(a[0]) && x.dst.startsWith(a[1]));
      if (l) { draw(); arrived(simulateArrival(l.id, Number(a[2]) || 1)); }
      return !!l;
    }
    case "arrival": {  // arrival:<ms> — wait until context goes in for real (a hook ran), at most that long
      const n = arrivalsSeen.length, until = Date.now() + (Number(arg) || 20000);
      while (arrivalsSeen.length === n && Date.now() < until) await new Promise(r => setTimeout(r, 100));
      return arrivalsSeen.length > n;
    }
    case "look": looks[arg] = { peek: peekText(), bar: barText(), ...motionDump(), arrivals: [...arrivalsSeen],
                                tags: [...document.querySelectorAll(".tag")].map(c => c.innerText),
                                stages: Object.fromEntries(S.visibleLinks.map(l => [`${l.src.slice(-4)}>${l.dst.slice(-4)}`, flow(l)?.stage ?? null])),
                                notices: [...document.querySelectorAll("#notices .notice")].map(n => n.innerText),
                                hint: document.getElementById("hint").hidden ? null : document.getElementById("hint").innerText,
                                handles: [...document.querySelectorAll(".card .lh")].map(h => getComputedStyle(h).opacity),
                                linkLabel: document.getElementById("link-label").hidden ? null : document.getElementById("link-label").innerText,
                                inView: allInView(), pane: !document.getElementById("terms").hidden,
                                newConv: document.querySelector('#sidebar [data-act="newconv"]')?.innerText ?? null,
                                // on-screen font size of each line tag and agent badge (10.5px times what the view scales it by)
                                labels: [...document.querySelectorAll("#tags .tag, .agents .badge")]
                                  .map(x => Math.round(10.5 * x.getBoundingClientRect().height / x.offsetHeight * 10) / 10),
                                rows: [...document.querySelectorAll("#side-list [data-space], #side-list [data-session]")]
                                  .map(r => `${r.tabIndex === 0 ? "*" : ""}${r.dataset.space != null ? `space:${r.dataset.space}` : r.dataset.session.slice(-4)}`),
                                focused: (f => f?.dataset?.space ?? f?.dataset?.session?.slice(-4) ?? f?.tagName ?? null)(document.activeElement) };
                              return true;
    case "zoom": setZoom(Number(arg)); return true;
    case "focus": document.querySelector(arg)?.focus(); return true;
    case "keyat": document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: arg, bubbles: true })); return true;
    case "pane": togglePane(arg !== "off"); return true;
    case "linkdrag": case "linkdrop": return linkDrag(cmd, a);
    case "selectedge": { const l = S.links.find(x => x.src.startsWith(a[0]) && x.dst.startsWith(a[1])); S.selection = l ? { kind: "edge", id: l.id } : null; draw(); return true; }
    case "fill": {   // fill:<selector>|<text> — type into a field (or choose in a list), then leave it
      const i = document.querySelector(a[0]);
      if (!i) return false;
      i.focus(); i.value = a.slice(1).join("|");
      i.dispatchEvent(new Event(i.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
      i.blur();
      return true;
    }
    // settings (step 4c), the same names and arguments as the Mac app's runner (tools/settings_parity.py)
    case "settings": await openSettings(arg || undefined); return true;
    case "settings!": document.getElementById("settings")?.close(); return true;
    case "setting": await E.run([{ op: "setting", key: a[0], value: a.slice(1).join("|") }]); return true;
    case "savemodel": await E.run([{ op: "model.save", id: a[0], name: a[1], provider: a[2], model: a[3] ?? "", smallModel: a[4] ?? "",
                                     baseURL: a[5] ?? "", sort: Number(a[6] ?? 0) }]); return true;
    case "delmodel": await E.run([{ op: "model.delete", id: arg }]); return true;
    case "setkey": await invoke("set_key", { name: a[0], value: a.slice(1).join("|") }); await reloadPrefsInfo(); await poll(); return true;
    case "addplace": await E.run([{ op: "place.add", path: a[0], ...(a[1] ? { node: findID(a[1]) } : {}) }]); return true;
    case "renameplace": { const p = placeAt(a[0]); if (p) await E.run([{ op: "place.rename", id: p.id, name: a[1] ?? "" }]); return !!p; }
    case "removeplace": { const p = placeAt(arg); if (p) await E.run([{ op: "place.remove", id: p.id }]); return !!p; }
    case "limited": await E.run([{ op: "node.limited", id: findID(a[0]), on: a[1] === "1" }]); return true;
    case "strict": await E.run([{ op: "node.strict", id: findID(a[0]), on: a[1] === "1" }]); return true;
    case "folder": { const p = placeAt(a[1]); if (p) await E.run([{ op: "node.folder", id: findID(a[0]), place: p.id, on: a[2] === "1" }]); return !!p; }
    case "key": {
      const [key, ...mods] = arg.split("+").reverse();
      const code = { "=": "Equal", "-": "Minus", "0": "Digit0" }[key] ?? "";
      document.dispatchEvent(new KeyboardEvent("keydown", { key, code, bubbles: true, metaKey: mods.includes("meta"), ctrlKey: mods.includes("ctrl"),
                                                             shiftKey: mods.includes("shift"), altKey: mods.includes("alt") }));
      return true;
    }
    case "drag": {   // drag:card|<id>|dx|dy · drag:link|<a>|<b> · drag:end|<src>|<dst>|tail|<c> · drag:row|<id>|x|y (world)
      const [kind, x, ...rest] = a;
      if (kind === "card") {
        const c = document.querySelector(`[data-node="${CSS.escape(findID(x))}"]`), r = c.getBoundingClientRect();
        const [dx, dy] = nums(rest), mid = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        await gesture(c.querySelector(".title"), { x: mid.x + dx * vp.zoom, y: mid.y + dy * vp.zoom }, mid);
      } else if (kind === "link") {
        const from = document.querySelector(`[data-node="${CSS.escape(findID(x))}"] .lh`);
        const to = S.hereIndex.get(findID(rest[0]));
        await gesture(from, clientAt(to));
      } else if (kind === "end") {
        const l = S.links.find(z => z.src.startsWith(x) && z.dst.startsWith(rest[0]));
        S.selection = { kind: "edge", id: l.id };
        draw();
        const h = document.querySelector(`#handles [data-end="${rest[1]}"]`);
        await gesture(h, clientAt(S.hereIndex.get(findID(rest[2]))));
      } else if (kind === "row") {
        const row = document.querySelector(`#side-list [data-session="${CSS.escape(findID(x))}"]`);
        await gesture(row, clientAt({ x: Number(rest[0]), y: Number(rest[1]) }));
      }
      await new Promise(r => setTimeout(r, 300));
      return true;
    }
  }
  return false;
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

/** look:<name> — what the peek, the line over the terminal and the motion layers showed at that moment */
const looks = {};

/** what the window shows, as text + counts (CTXGRAPH_TEST_DUMP screen check) */
// screen checks run in a hidden window: page errors go into the dump instead of vanishing
const pageErrors = [];
addEventListener("error", e => pageErrors.push(`${e.message} (${e.filename?.split("/").pop()}:${e.lineno})`));
addEventListener("unhandledrejection", e => pageErrors.push(`unhandled: ${e.reason?.stack ?? e.reason}`));

/** linkdrag:<a>|<b> — press a card's ⊕ and hold it over another card (as a hand would); linkdrop lets go there */
let held = null;
function linkDrag(cmd, a) {
  const graph = document.getElementById("graph");
  const fire = (type, el, x, y) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 7, button: 0, buttons: 1,
                                                                             isPrimary: true, clientX: x, clientY: y }));
  if (cmd === "linkdrop") {
    if (!held) return false;
    fire("pointerup", graph, held.x, held.y);
    held = null;
    return true;
  }
  const card = id => document.querySelector(`.card[data-node^="${CSS.escape(id)}"]`);
  const h = card(a[0])?.querySelector(".lh"), to = card(a[1]);
  if (!h || !to) return false;
  const r = h.getBoundingClientRect(), q = to.getBoundingClientRect();
  held = { x: q.left + q.width / 2, y: q.top + q.height / 2 };
  fire("pointerdown", h, r.left + r.width / 2, r.top + r.height / 2);
  fire("pointermove", graph, (r.left + held.x) / 2, (r.top + held.y) / 2);
  fire("pointermove", graph, held.x, held.y);
  return true;
}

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
    update: updateDump(),
    prefs: prefsView(),
    termFont: termFontDump(),
    marks: termMarks(),
    looks, arrivals: arrivalsSeen,
    graph: {
      space: spaceName(S.space),
      spaces: S.spaces.map(sp => ({ name: sp.name, cards: [...(S.placed.get(sp.id) ?? new Map())].map(([id, p]) => `${id.slice(-4)}@${p.x},${p.y}`) })),
      links: S.links.map(l => `${l.src.slice(-4)}>${l.dst.slice(-4)}`),
      labels: [...S.labels].map(([k, v]) => `${k.slice(-4)}=${v}`),
      selection: S.selection ? `${S.selection.kind}:${S.selection.id.split(">").map(x => x.slice(-4)).join(">")}` : null,
      inspector: document.getElementById("inspector").hidden ? null : document.getElementById("inspector").innerText,
      dialog: document.querySelector("dialog[open]")?.innerText ?? null,
    },
  }, null, 1);
}

start().catch(e => {
  document.body.innerHTML = `<pre style="padding:20px;white-space:pre-wrap">${String(e?.stack ?? e).replace(/</g, "&lt;")}</pre>`;
});
