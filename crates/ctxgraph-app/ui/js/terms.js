// Terminal tabs (step 3). A tab is a conversation resumed in Claude Code or a plain shell. Each runs in a holder
// that outlives the app (Rust: term.rs → ctxgraph::pty): quitting only lets go, the next start attaches again and the
// screen comes back. Closing a tab is the only thing that ends its program.
// Mac app parts ported: TerminalManager (Terminals.swift), TabStrip / TabChip / TabDot / TabBody and the
// cards under it (TermViews.swift), the font settings, reopening for a new folder scope, the tab menu (TabMenu),
// putting idle conversations to sleep (sleepIdle) and the line over the tab (ContextBar + IncomingFlows: model, folder,
// each incoming context's state, "v3 arrived" right after it goes in). Not yet: split panes, vertical tabs,
// notifications, the branch and ports in that line.
import { Terminal } from "../vendor/xterm/xterm.mjs";
import { FitAddon } from "../vendor/xterm/addon-fit.mjs";
import { Unicode11Addon } from "../vendor/xterm/addon-unicode11.mjs";
import { WebglAddon } from "../vendor/xterm/addon-webgl.mjs";
import { t } from "./i18n.js";
import { esc, oneLine, basename, shortPath, env as fmtEnv } from "./fmt.js";
import { icon } from "./icons.js";
import { popup, pickMenu } from "./menu.js";
import { S, node, session, title as nodeTitle, spaceName, sources, targets, scope, placeTitle, flow, arrival, linkId } from "./store.js";
import { termFace, termSize, termFamily, sandboxKey } from "./settings.js";

let invoke = null, on = {}, el = {};
const tabs = [];              // saved: {id, kind, cwd, model, isNew, space, awake?}
const marks = {};             // screen checks: tab states at a named moment (mark:<name>)
const views = new Map();      // id → live terminal + state (tabs opened or restored since the app started)
let active = {};              // space → tab id
let visible = false, width = null, saveTimer = 0, restored = false;
let gl = null, glLost = 0;    // the one WebGL renderer, on the terminal that is on screen

// Settings → Terminal: D2Coding (bundled like the Mac app's, fetched from Rust the first time it's used) or the platform's
// monospace, at term_font points. The WebGL renderer draws box characters itself, so frames stay solid in either.
let font = { face: null, size: 13, family: "monospace" }, d2 = null;   // set by applyTermFont at mount
const R = 82, O = 79, X = 88, D = 68, F = 70;
const isMac = navigator.userAgent.includes("Mac");

// ── public ──

export function mountTerms(root, invokeFn, handlers) {
  invoke = invokeFn;
  on = handlers;
  applyTermFont();
  root.innerHTML = `
    <div class="tstrip">
      <div class="tchips" role="tablist" aria-label="${esc(t("터미널 탭"))}"></div>
      <div class="tbtns">
        <button type="button" class="tbtn" data-act="shell">${icon("plus")}</button>
        <button type="button" class="tbtn" data-act="hide">${icon("sidebarRight")}</button>
      </div>
    </div>
    <div class="tbar" hidden></div>
    <div class="tbody" role="tabpanel">
      <div class="thosts"></div>
      <div class="tover" aria-live="polite"></div>
    </div>`;
  el = { root, chips: root.querySelector(".tchips"), hosts: root.querySelector(".thosts"), over: root.querySelector(".tover"),
         bar: root.querySelector(".tbar"),
         split: document.getElementById("tsplit") };
  const label = (sel, text) => { const b = root.querySelector(sel); b.title = text; b.setAttribute("aria-label", text); };
  label('[data-act="shell"]', t("새 셸"));
  label('[data-act="hide"]', t("터미널 패널 숨기기 (⌘J)"));
  root.addEventListener("click", onClick);
  // a name in the line over the tab selects its arrow on the graph
  el.bar.addEventListener("click", e => { const b = e.target.closest?.("[data-src]"); if (b) on.selectEdge?.(b.dataset.src); });
  el.chips.addEventListener("contextmenu", e => {
    const c = e.target.closest?.("[data-tab]");
    if (!c) return;
    e.preventDefault();
    popup(tabMenu(c.dataset.tab));
  });
  el.chips.addEventListener("keydown", e => {
    const c = e.target.closest?.("[data-tab]");
    if (!c) return;
    if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
      e.preventDefault();
      const r = c.getBoundingClientRect();
      popup(tabMenu(c.dataset.tab), { x: r.left, y: r.bottom });
      return;
    }
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); show(c.dataset.tab); }
    if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); close(c.dataset.tab); }
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      const list = spaceTabs(), i = list.findIndex(x => x.id === c.dataset.tab);
      const next = list[(i + (e.key === "ArrowRight" ? 1 : -1) + list.length) % list.length];
      if (next) { e.preventDefault(); show(next.id, { focus: false }); el.chips.querySelector(`[data-tab="${next.id}"]`)?.focus(); }
    }
  });
  new ResizeObserver(() => requestAnimationFrame(fitActive)).observe(el.hosts);
  bindSplitter();
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => { for (const v of views.values()) v.term.options.theme = theme(); });
  restore();
}

/** Use the face and size the settings say, in every terminal (after each snapshot; cheap when nothing changed) */
export function applyTermFont() {
  const face = termFace(), size = termSize();
  if (face === font.face && size === font.size) return;
  font = { face, size, family: termFamily(face) };
  const set = () => {
    for (const v of views.values()) { v.term.options.fontFamily = font.family; v.term.options.fontSize = font.size; }
    fitActive();
  };
  set();
  if (face === "d2coding") loadD2().then(ok => {
    if (!ok || font.face !== "d2coding") return;
    // the family string is unchanged, so make xterm measure the cells again now that the font is there
    for (const v of views.values()) { v.term.options.fontFamily = "monospace"; v.term.options.fontFamily = font.family; }
    gl?.addon.clearTextureAtlas?.();
    fitActive();
  });
}

function loadD2() {
  if (!window.__TAURI__) return Promise.resolve(false);
  d2 ??= (async () => {
    for (const [bold, weight] of [[false, "400"], [true, "700"]]) {
      const buf = await invoke("term_font_data", { bold });
      document.fonts.add(await new FontFace("D2Coding", buf, { weight }).load());
    }
    return true;
  })().catch(() => false);
  return d2;
}

export const termFontDump = () => ({ ...font, d2: document.fonts.check(`${font.size}px "D2Coding"`) });

/** The tab runs with an older folder scope than the conversation has now (strict mode changed): reopen to apply */
export function scopeStale(id) {
  const tab = tabs.find(x => x.id === id), v = views.get(id);
  if (!tab || tab.kind !== "claude" || v?.state !== "running") return false;
  const applied = v.scope == null || v.scope === "all" ? "none" : v.scope;
  return applied !== sandboxKey(id);
}

/** Reopen for the new scope (asks first while Claude is working); the conversation continues */
export async function reopenForScope(id) {
  if (session(id)?.live_status === "busy" && !await on.confirm?.(t("작업 중인 대화를 다시 열까요?"),
    t("Claude 가 아직 작업 중이에요. 다시 열면 지금 작업이 중단돼요. 대화 기록은 그대로 이어져요."), t("다시 열기"))) return;
  await restart(id);
}

export const hasTab = id => tabs.some(x => x.id === id);
export const paneVisible = () => visible;

/** Double-click on a card, the inspector button: continue this conversation in a tab (or go to its tab).
 *  With `model`: open it with that model profile (an open tab is closed and opened again, asking first). */
export async function openNode(id, model) {
  let tab = tabs.find(x => x.id === id);
  if (tab) {
    if (tab.space !== S.space) {
      // a card in this workspace brings its tab here; otherwise go where the tab is
      if (node(id)?.spaces?.includes(S.space)) moveTabs([{ id, from: tab.space }], S.space); else on.space?.(tab.space);
    }
    const v = views.get(id);
    if (model && model !== tab.model) {
      if (v?.state === "running") {
        const name = S.snap?.models?.find(m => m.id === model)?.name ?? model;
        const ok = await on.confirm?.(t("«%@» 로 다시 열까요?", name),
          t("지금 열린 Claude 를 닫고 같은 대화를 새 모델로 이어서 열어요. 대화 기록은 그대로예요. 작업 중이면 중단돼요."), t("다시 열기"));
        if (!ok) return show(id);
      }
      tab.model = model;
      show(id);
      return restart(id);
    }
    if (!v || v.state === "dormant") restart(id);
    show(id);
    return;
  }
  const n = node(id), s = session(id);
  const here = n?.spaces?.includes(S.space) ?? true;
  tab = { id, kind: "claude", cwd: n?.cwd ?? s?.cwd ?? fmtEnv.home, model: model ?? n?.modelID ?? "claude", isNew: false,
          space: here ? S.space : (n?.spaces?.[0] ?? S.space) };
  if (tab.space !== S.space) on.space?.(tab.space);
  tabs.push(tab);
  show(id);
  start(tab);
}

/** A new conversation (TerminalManager.openNew): its card is placed first (next to `linkTo`, or at `at`), then Claude
 *  Code starts with --session-id. linkTo's context goes into it. */
export async function openNew({ cwd, linkTo, model, at } = {}) {
  const dir = cwd ?? (linkTo && node(linkTo)?.cwd) ?? defaultCwd();
  const id = await invoke("new_session_id");
  const tab = { id, kind: "claude", cwd: dir, model: model ?? S.settings.default_model ?? "claude", isNew: true, space: S.space };
  if (!S.snap?.models?.some(m => m.id === tab.model)) tab.model = "claude";
  await on.pending?.(id, dir, linkTo, at);
  tabs.push(tab);
  show(id);
  start(tab);
  return id;
}

/** the newest conversation's folder (TerminalManager.defaultCwd) */
const defaultCwd = () => S.sessions.find(s => s.cwd)?.cwd ?? fmtEnv.home;

/** cards moved to another workspace take their tabs along: [{id, from}] (only tabs that were in `from`) */
export function moveTabs(moved, target) {
  let changed = false;
  for (const m of moved) {
    const tab = tabs.find(x => x.id === m.id);
    if (!tab || tab.space === target || (m.from != null && tab.space !== m.from)) continue;
    if (active[tab.space] === tab.id) active[tab.space] = tabs.find(x => x.space === tab.space && x !== tab)?.id;
    tab.space = target;
    active[target] ??= tab.id;
    changed = true;
  }
  if (changed) { renderTerms(); save(); }
}

/** a deleted workspace: its tabs go to `into`, behind the ones there */
export function mergeSpace(from, into) {
  const list = tabs.filter(x => x.space === from);
  if (!list.length) return;
  moveTabs(list.map(x => ({ id: x.id, from })), into);
  delete active[from];
  save();
}

export const tabsIn = sp => tabs.filter(x => x.space === sp).length;

export function openShell(cwd) {
  const id = "sh-" + crypto.randomUUID().slice(0, 13);
  const cur = tabs.find(x => x.id === active[S.space]);
  const tab = { id, kind: "shell", cwd: cwd ?? cur?.cwd ?? fmtEnv.home, model: "shell", isNew: false, space: S.space };
  tabs.push(tab);
  show(id);
  start(tab);
  return id;
}

export function togglePane(force) {
  visible = force ?? !visible;
  layout();
  save();
  if (visible) requestAnimationFrame(() => { fitActive(); views.get(active[S.space])?.term.focus(); });
}

/** The graph moved to another workspace: its tabs come with it */
export function spaceChanged() {
  if (!active[S.space]) active[S.space] = spaceTabs()[0]?.id;
  renderTerms();
}

export function renderTerms() {
  if (!el.root) return;
  layout();
  const list = spaceTabs();
  if (active[S.space] && !list.some(x => x.id === active[S.space])) active[S.space] = list[0]?.id;
  const cur = active[S.space];
  // only touch the DOM when something changed: the overlay is a live region, and a chip under the pointer must survive
  const chips = list.map(tab => chipHTML(tab, tab.id === cur)).join("");
  if (chips !== el.chips.dataset.html) {
    const keep = document.activeElement?.closest?.("[data-tab]")?.dataset.tab;
    el.chips.innerHTML = chips;
    el.chips.dataset.html = chips;
    if (keep) el.chips.querySelector(`[data-tab="${CSS.escape(keep)}"]`)?.focus();
  }
  el.root.querySelector(".tbody").setAttribute("aria-label", cur ? tabTitle(tabs.find(x => x.id === cur)) : t("열린 터미널 없음"));
  for (const [id, v] of views) v.host.classList.toggle("on", id === cur && showsTerminal(v));
  if (showsTerminal(views.get(cur))) useGL(views.get(cur));
  const over = cur ? overHTML(tabs.find(x => x.id === cur), views.get(cur)) : emptyHTML();
  if (over !== el.over.dataset.html) { el.over.innerHTML = over; el.over.dataset.html = over; }
  const bar = cur ? barHTML(tabs.find(x => x.id === cur)) : "";
  if (bar !== el.bar.dataset.html) {
    const keep = document.activeElement?.closest?.(".tbar [data-src]")?.dataset.src;
    el.bar.innerHTML = bar;
    el.bar.dataset.html = bar;
    el.bar.hidden = !bar;
    if (keep) el.bar.querySelector(`[data-src="${CSS.escape(keep)}"]`)?.focus();
  }
  // a conversation put to sleep wakes as soon as its tab is on screen again
  if (visible && views.get(cur)?.slept) queueMicrotask(() => wake(cur));
}

/** the line over the tab: model · folder · work folders · incoming context, each with its state · what it sends to.
 *  Each part carries its own separator, so a part the pane is too narrow for (CSS container query) leaves no stray dot. */
function barHTML(tab) {
  if (!tab) return "";
  const shell = tab.kind === "shell", id = tab.id, at = Date.now() / 1000;
  const part = (cls, html) => `<span class="part ${cls}">${html}</span>`;
  const parts = [];
  if (shell) parts.push(part("p-kind", `${icon("terminal", "bi")}<span>${esc(t("셸"))}</span>`));
  else {
    const m = S.snap?.models?.find(x => x.id === tab.model)?.name;
    if (m) parts.push(part("p-model", `<span class="ell" title="${esc(m)}">${esc(m)}</span>`));
  }
  const dir = shortPath(node(id)?.cwd ?? session(id)?.cwd ?? tab.cwd);
  parts.push(part("p-path", `<span class="ell" title="${esc(dir)}">${esc(dir)}</span>`));
  if (!shell) {
    const sc = scope(id);
    if (sc) parts.push(part("p-scope lead", `${icon("folder", sc.length ? "bi" : "bi fail")}<span class="ell">${esc(sc.length ? sc.map(placeTitle).join(", ") : t("작업 폴더 없음"))}</span>`));
    const inc = sources(id);
    if (inc.length) {
      const items = inc.map(src => {
        const l = { src, dst: id, id: linkId(src, id) }, f = flow(l), a = arrival(l.id, at);
        const name = `<span class="nm">«${esc(oneLine(nodeTitle(src), 18))}»</span>`;
        const state = a ? `<span class="arr">${esc(t("v%lld 들어옴", a.version))}</span>`
          : f ? `<span class="st ${f.done ? "" : f.labelClass}">${esc(f.short(at))}</span>` : "";
        const help = f ? `«${nodeTitle(src)}»: ${f.stageText(at)}` : "";
        return `<button type="button" class="tsrc" data-src="${esc(l.id)}" title="${esc(help)}">${name}${state}</button>`;
      });
      parts.push(part("p-in lead", `${icon("arrowDownLeft", "bi in")}<span class="lbl">${esc(t("받는 맥락:"))}</span>${items.join("")}`));
    }
    const out = targets(id);
    if (out.length) parts.push(part("p-out lead", `${icon("arrowUpRight", "bi")}<span class="ell">${esc(t("보냄: ") + out.map(nodeTitle).join(", "))}</span>`));
  }
  return parts.join("");
}

/** screen checks: the line over the terminal */
export const barText = () => (el.bar && !el.bar.hidden ? el.bar.innerText.replace(/\s+/g, " ").trim() : null);

/** CTXGRAPH_TEST_DUMP: tabs and what each terminal shows */
export function termsDump() {
  return tabs.map(tab => {
    const v = views.get(tab.id);
    const buf = v?.term.buffer.active, lines = [];
    if (buf) for (let i = 0; i < buf.length; i++) lines.push(buf.getLine(i)?.translateToString(true) ?? "");
    return { id: tab.id, kind: tab.kind, space: tab.space, title: tabTitle(tab), state: v?.state ?? "none", code: v?.code ?? null,
             fresh: v?.fresh ?? null, slept: !!v?.slept, awake: !!tab.awake, text: lines.join("\n").trimEnd() };
  });
}

/** marks set by mark:<name> during the run */
export const termMarks = () => marks;

/** CTXGRAPH_TEST_ACTIONS="shell:<dir>;;type:<text>;;wait:<ms>;;open:<id prefix>;;click:<card button>;;close;;close!;;dump"
 *  (screen checks; the steps act on the active tab; close asks first like ×, close! doesn't) */
export async function runTestActions(spec, dump) {
  try {
    await runSteps(spec, dump);
  } catch (e) {
    // a failing step must still end the run (the dump carries the error), or CI would only see a timeout
    window.dispatchEvent(new PromiseRejectionEvent("unhandledrejection", { promise: Promise.resolve(), reason: e }));
    dump();
  }
}

async function runSteps(spec, dump) {
  for (const step of spec.split(";;")) {
    const i = step.indexOf(":"), cmd = i < 0 ? step : step.slice(0, i), arg = i < 0 ? "" : step.slice(i + 1);
    if (cmd === "wait") { await sleep(Number(arg) || 1000); continue; }
    await sleep(600);
    if (cmd === "shell") openShell(arg || undefined);
    else if (cmd === "open") { const n = S.nodes.find(n => n.id.startsWith(arg)); if (n) openNode(n.id); }
    else if (cmd === "type") { const id = active[S.space]; if (id) invoke("term_input", { id, data: arg + "\r" }); }
    else if (cmd === "close" || cmd === "close!") { const id = active[S.space]; if (id) await close(id, cmd === "close!"); }
    else if (cmd === "click") el.root.querySelector(`.tover [data-act="${arg}"]`)?.click();
    else if (cmd === "press") document.querySelector(arg)?.click();
    else if (cmd === "dump") { await sleep(400); dump(); }
    else if (cmd === "mark") marks[arg] = termsDump().map(({ text, ...x }) => ({ ...x, text: text.slice(-400) }));
    else if (on.step) await on.step(cmd, arg);
  }
}

// ── tabs ──

const spaceTabs = () => tabs.filter(x => x.space === S.space);

function tabTitle(tab) {
  if (tab.kind === "shell") {
    const v = views.get(tab.id);
    if (v?.osTitle) return v.osTitle;
    return tab.cwd === fmtEnv.home ? "~" : basename(tab.cwd);
  }
  return nodeTitle(tab.id) || tab.id.slice(0, 8);
}

function show(id, { focus = true } = {}) {
  const tab = tabs.find(x => x.id === id);
  if (!tab) return;
  active[tab.space] = id;
  visible = true;
  renderTerms();
  save();
  requestAnimationFrame(() => { fitActive(); if (focus) views.get(id)?.term.focus(); });
}

async function close(id, force = false) {
  const tab = tabs.find(x => x.id === id), v = views.get(id);
  if (!tab) return;
  // like the Mac app, ask first when closing would stop work: Claude answering, or programs running in a shell
  if (!force && v?.state === "running") {
    if (tab.kind === "claude" && session(id)?.live_status === "busy") {
      v.confirm = { head: t("작업 중인 대화를 닫을까요?"),
                    body: t("Claude 가 아직 작업 중이에요. 탭을 닫으면 지금 작업이 중단돼요. 대화 기록은 남아서 나중에 이어서 열 수 있어요.") };
    } else if (tab.kind === "shell") {
      const inf = await invoke("term_info", { id }).catch(() => null);
      if (inf?.procs > 0) {
        const ports = inf.ports?.length ? t(" (포트 %@)", inf.ports.join(", ")) : "";
        v.confirm = { head: t("실행 중인 프로그램이 있는 셸을 닫을까요?"),
                      body: t("이 셸에서 프로그램 %lld개가 돌고 있어요", inf.procs) + ports + t(". 탭을 닫으면 함께 종료돼요.") };
      }
    }
    if (v.confirm) { show(id, { focus: false }); el.over.querySelector('[data-act="force-close"]')?.focus(); return; }
  }
  const list = spaceTabs(), i = list.findIndex(x => x.id === id);
  tabs.splice(tabs.indexOf(tab), 1);
  dispose(id);
  if (active[tab.space] === id) active[tab.space] = (list[i + 1] ?? list[i - 1])?.id;
  renderTerms();
  save();
  const next = active[S.space];
  if (next) requestAnimationFrame(() => { fitActive(); views.get(next)?.term.focus(); });
  await invoke("term_close", { id });   // the only place a program is ended
}

/** Open the tab again (ended, dormant, or a failed start). Shells start fresh in their last folder. */
async function restart(id) {
  const tab = tabs.find(x => x.id === id);
  if (!tab) return;
  dispose(id);
  await invoke("term_close", { id });
  // a conversation started here stays new until its transcript shows up in the list
  if (tab.kind === "claude") tab.isNew = !session(id) && (tab.isNew || !node(id));
  start(tab);
}

// ── one terminal ──

/** colors from the --term-* tokens in app.css (TerminalManager.style: the Mac app's terminal colors) */
function theme() {
  const css = getComputedStyle(document.documentElement), v = k => css.getPropertyValue(k).trim();
  return { background: v("--term-bg"), foreground: v("--term-fg"), cursor: v("--accent"), cursorAccent: v("--term-bg"),
           selectionBackground: v("--term-selection") };
}

function makeView(tab) {
  const host = document.createElement("div");
  host.className = "thost";
  host.dataset.id = tab.id;
  el.hosts.append(host);
  const term = new Terminal({ fontFamily: font.family, fontSize: font.size, lineHeight: 1, scrollback: 10000,
                              cursorBlink: !matchMedia("(prefers-reduced-motion: reduce)").matches,
                              allowProposedApi: true, macOptionIsMeta: false, theme: theme() });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = "11";
  // Ctrl+= / Ctrl+− / Ctrl+0 resize the text (main.js) instead of reaching the program; a Mac uses ⌘, which xterm ignores
  if (!navigator.userAgent.includes("Mac")) {
    term.attachCustomKeyEventHandler(e => !(e.ctrlKey && !e.altKey && !e.metaKey && /^(Equal|Minus|Digit0|NumpadAdd|NumpadSubtract|Numpad0)$/.test(e.code)));
  }
  term.open(host);
  const v = { id: tab.id, term, fit, host, state: "checking", code: null, message: "", fresh: true, dropping: false,
              dropUntil: 0, held: "", osTitle: "", pid: null, busy: false, confirm: null, gone: false };
  term.onData(d => input(v, d));
  term.onResize(({ rows, cols }) => { if (v.state === "running") invoke("term_resize", { id: v.id, rows, cols }); });
  term.onTitleChange(s => { v.osTitle = oneLine(s, 60); renderTerms(); });
  views.set(tab.id, v);
  return v;
}

/** WebGL draws box and block characters itself (no dashed frames) and keeps up with Claude Code's redraws.
 *  Only the terminal on screen gets it, so many tabs never mean many GPU contexts; without WebGL the DOM renderer stays. */
function useGL(v) {
  if (gl?.v === v || glLost >= 3) return;
  if (gl) { try { gl.addon.dispose(); } catch { /* already gone */ } gl = null; }
  try {
    const addon = new WebglAddon();
    addon.onContextLoss(() => { glLost++; addon.dispose(); if (gl?.addon === addon) gl = null; });
    v.term.loadAddon(addon);
    gl = { v, addon };
  } catch {
    glLost = 3;   // no WebGL here
  }
}

function dispose(id) {
  const v = views.get(id);
  if (!v) return;
  if (gl?.v === v) gl = null;   // term.dispose() disposes the addon
  v.gone = true;
  views.delete(id);
  v.term.dispose();
  v.host.remove();
}

const showsTerminal = v => v && (v.state === "running" || v.state === "exited");

async function start(tab, { attachOnly = false, here = false } = {}) {
  const v = views.get(tab.id) ?? makeView(tab);
  v.state = tab.kind === "shell" || attachOnly ? "checking" : "launching";
  renderTerms();
  fitActive();
  const Channel = window.__TAURI__?.core?.Channel ?? (window.CTX_MOCK?.terms ? class { onmessage = null; } : null);
  if (!Channel) { Object.assign(v, { state: "failed", message: t("미리보기에서는 터미널을 열 수 없어요") }); return renderTerms(); }
  const ch = new Channel();
  ch.onmessage = buf => frame(v, new Uint8Array(buf));
  let r;
  try {
    r = await invoke("term_open", { req: { id: tab.id, kind: tab.kind, cwd: tab.cwd, model: tab.model, isNew: tab.isNew,
                                           rows: v.term.rows, cols: v.term.cols, attachOnly, here }, ch });
  } catch (e) {
    r = { state: "failed", message: String(e) };
  }
  if (v.gone) return;
  if (r.state === "running") { if (v.state !== "exited") v.state = "running"; v.scope = r.scope ?? null; }
  else Object.assign(v, { state: r.state, message: r.message ?? "", pid: r.pid ?? null, busy: !!r.busy });
  renderTerms();
  if (v.state === "running" && active[S.space] === tab.id) requestAnimationFrame(() => { fitActive(); v.term.focus(); });
}

function frame(v, u) {
  if (v.gone || !u.length) return;
  const k = u[0], p = u.subarray(1);
  if (k === F) v.fresh = p[0] === 1;
  else if (k === R) {
    v.term.write(p);
    if (p.length && !v.fresh) {
      // the redrawn output may hold terminal queries (colors, cursor position): xterm answers them again,
      // and those answers would reach the program as typing. Drop input until our own DSR 5 comes back.
      v.term.write("\x1b[5n");
      v.dropping = true;
      v.dropUntil = Date.now() + 3000;
    }
  } else if (k === O) v.term.write(p);
  else if (k === X) {
    v.code = new DataView(p.buffer, p.byteOffset, 4).getInt32(0);
    v.state = "exited";
    renderTerms();
  } else if (k === D) {
    v.state = "away";
    renderTerms();
  } else if (k === 0 && v.state === "running") {
    v.state = "exited";   // the holder went away without an exit code
    renderTerms();
  }
}

function input(v, d) {
  if (v.state !== "running") return;
  if (v.dropping) {
    if (Date.now() > v.dropUntil) v.dropping = false;
    else {
      v.held += d;
      const i = v.held.indexOf("\x1b[0n");
      if (i < 0) { v.held = v.held.slice(-3); return; }
      d = v.held.slice(i + 4);
      v.held = "";
      v.dropping = false;
      if (!d) return;
    }
  }
  invoke("term_input", { id: v.id, data: d });
}

function fitActive() {
  const v = views.get(active[S.space]);
  if (!v || !visible || !v.host.offsetWidth) return;
  try { v.fit.fit(); } catch { /* not measurable yet */ }
}

// ── restore ──

async function restore() {
  const saved = await invoke("tabs_load").catch(() => null);
  if (saved?.tabs) {
    for (const x of saved.tabs) if (x?.id && !hasTab(x.id)) tabs.push({ id: x.id, kind: x.kind === "shell" ? "shell" : "claude", cwd: x.cwd ?? fmtEnv.home,
                                                                         model: x.model ?? "claude", isNew: !!x.isNew, space: x.space ?? S.space,
                                                                         ...(x.awake ? { awake: true } : {}) });
    active = saved.active ?? {};
    visible = !!saved.visible && tabs.length > 0;
    width = saved.width ?? null;
  }
  restored = true;
  renderTerms();
  for (const tab of [...tabs]) await start(tab, { attachOnly: true });
  // holders that run without a tab (the app was killed before it saved): bring them in, unless another
  // window shows them right now — nothing should keep running unseen
  const live = await invoke("term_list").catch(() => []);
  for (const m of live ?? []) {
    const id = m.session;
    if (typeof id !== "string" || hasTab(id) || m.attached) continue;
    const shell = m.kind === "shell" || id.startsWith("sh-");
    const tab = { id, kind: shell ? "shell" : "claude", cwd: m.cwd ?? fmtEnv.home, model: m.model ?? "claude", isNew: !!m.isNew, space: S.space };
    tabs.push(tab);
    active[S.space] ??= id;
    await start(tab, { attachOnly: true });
  }
  save();
  sleepLoop();
  on.restored?.();
}

// ── idle conversations go to sleep (TerminalManager.sleepIdle) ──
// Each open conversation keeps a Claude of about 100 MB. With Settings → Terminal → "Put idle conversations to sleep"
// on, a Claude tab that isn't on screen, isn't marked Keep Awake and that the core finds idle for that many hours
// (no message, no tool command, no schedule) has its Claude ended. The tab and the card stay; showing the tab
// resumes the same conversation. Same setting as the Mac app (settings.sleep_idle_hours, unset = off).

export const sleepHours = () => { const h = parseFloat(S.settings.sleep_idle_hours); return Number.isFinite(h) && h > 0 ? h : 0; };

function sleepLoop() {
  const every = Math.max(1, Number(on.sleepCheck) || 300) * 1000;   // screen checks: CTXGRAPH_SLEEP_CHECK seconds
  const tick = () => sleepIdle().finally(() => setTimeout(tick, every));
  setTimeout(tick, Math.min(60000, every));                           // not right at start
}

const canSleep = tab => tab.kind === "claude" && views.get(tab.id)?.state === "running" && !tab.awake && active[S.space] !== tab.id;

async function sleepIdle() {
  const hours = sleepHours();
  if (!hours) return;
  const ids = tabs.filter(canSleep).map(x => x.id);
  if (!ids.length) return;
  const r = await invoke("sleep_candidates", { ids, hours }).catch(() => null);
  for (const id of r?.sleep ?? []) putToSleep(id);
}

function putToSleep(id) {
  const tab = tabs.find(x => x.id === id);
  if (!tab || !canSleep(tab)) return;   // shown or marked while we asked
  dispose(id);
  invoke("term_close", { id }).catch(() => {});
  Object.assign(makeView(tab), { state: "dormant", slept: true });
  renderTerms();
}

function wake(id) {
  const v = views.get(id);
  if (!v?.slept || v.state !== "dormant") return;
  v.slept = false;
  restart(id);
}

// ── the tab's menu (TabMenu) ──

export function tabMenu(id) {
  const tab = tabs.find(x => x.id === id), v = views.get(id);
  if (!tab) return [];
  const st = v?.state;
  const dir = async () => (await invoke("term_info", { id }).catch(() => null))?.cwd ?? tab.cwd;
  return [
    { key: "shellhere", label: t("이 폴더에서 새 셸"), act: async () => openShell(await dir()) },
    { sep: true },
    { key: "reveal", label: isMac ? t("Finder 에서 보기") : t("폴더 열기"),
      act: async () => invoke("reveal", { path: await dir() }).catch(e => on.notice?.(String(e))) },
    { key: "copypath", label: t("경로 복사"), act: async () => {
      const d = await dir();
      try { await navigator.clipboard.writeText(d); on.notice?.(t("경로 복사함: %@", shortPath(d))); } catch (e) { on.notice?.(String(e)); }
    } },
    tab.kind === "claude" && node(id) ? { key: "select", label: t("그래프에서 선택"), act: () => on.reveal?.(id) } : null,
    tab.kind === "claude" && sleepHours() > 0
      ? { key: "awake", label: t("잠재우지 않기"), checked: !!tab.awake, act: () => setAwake(id, !tab.awake) } : null,
    { sep: true },
    st && st !== "running" && st !== "checking" && st !== "launching" ? { key: "restart", label: t("다시 열기"), act: () => restart(id) } : null,
    { key: "close", label: t("탭 닫기"), act: () => close(id) },
  ];
}

function setAwake(id, on_) {
  const tab = tabs.find(x => x.id === id);
  if (!tab) return;
  if (on_) tab.awake = true; else delete tab.awake;
  save();
}

/** screen checks: menu:tab:<id prefix>|<key> */
export function testTabMenu(prefix, path) {
  const tab = tabs.find(x => x.id.startsWith(prefix));
  return tab ? pickMenu(tabMenu(tab.id), path) : false;
}

function save() {
  if (!restored) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => invoke("tabs_save", { tabs: { tabs, active, visible, width } }).catch(() => {}), 300);
}

// ── layout: graph | splitter | terminals ──

function layout() {
  const app = document.getElementById("app");
  app.classList.toggle("with-terms", visible);
  el.root.hidden = !visible;
  el.split.hidden = !visible;
  if (width) app.style.setProperty("--tw", `${width}px`);
  if (visible) {
    el.split.setAttribute("aria-valuemin", "360");
    el.split.setAttribute("aria-valuemax", String(Math.round(maxWidth())));
    el.split.setAttribute("aria-valuenow", String(Math.round(el.root.getBoundingClientRect().width)));
  }
}

function bindSplitter() {
  const sp = el.split;
  sp.setAttribute("role", "separator");
  sp.setAttribute("aria-orientation", "vertical");
  sp.setAttribute("aria-label", t("터미널 패널 크기"));
  sp.tabIndex = 0;
  let start = null;
  sp.addEventListener("pointerdown", e => {
    start = { x: e.clientX, w: el.root.getBoundingClientRect().width };
    sp.setPointerCapture(e.pointerId);
    sp.classList.add("drag");
    document.getElementById("app").classList.add("dragging");
  });
  sp.addEventListener("pointermove", e => {
    if (!start) return;
    setWidth(start.w + (start.x - e.clientX));
  });
  const end = () => {
    if (!start) return;
    start = null;
    sp.classList.remove("drag");
    document.getElementById("app").classList.remove("dragging");
    save();
  };
  sp.addEventListener("pointerup", end);
  sp.addEventListener("pointercancel", end);
  sp.addEventListener("lostpointercapture", end);
  sp.addEventListener("keydown", e => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    setWidth(el.root.getBoundingClientRect().width + (e.key === "ArrowLeft" ? 40 : -40));
    save();
  });
}

function maxWidth() {
  const app = document.getElementById("app").getBoundingClientRect().width;
  return Math.max(360, app - document.getElementById("sidebar").getBoundingClientRect().width - 360 - 5);
}

function setWidth(w) {
  width = Math.round(Math.max(360, Math.min(w, maxWidth())));
  layout();
}

// ── drawing ──

/** TabDot: [css class, what it means] */
function dot(tab, v) {
  const st = v?.state ?? "checking";
  if (st === "running" && tab.kind === "claude" && session(tab.id)?.live_status === "busy") return ["busy", t("작업 중")];
  if (st === "running") return ["run", t("실행 중")];
  if (st === "dormant" && v.slept) return ["slept", t("잠재워 둠")];
  if (st === "exited" || st === "dormant" || st === "away") return ["off", t("꺼져 있어요")];
  if (st === "failed") return ["fail", t("이 모델로 열 수 없어요")];
  return ["wait", t("여는 중…")];
}

function chipHTML(tab, on_) {
  const v = views.get(tab.id), name = tabTitle(tab), [cls, state] = dot(tab, v);
  const badge = tab.kind === "claude" && tab.model && tab.model !== "claude"
    ? `<span class="tbadge">${esc(S.snap?.models?.find(m => m.id === tab.model)?.name ?? tab.model)}</span>` : "";
  return `<div class="tchip${on_ ? " on" : ""}" role="tab" tabindex="${on_ ? 0 : -1}" aria-selected="${on_}" data-tab="${esc(tab.id)}"
    title="${esc(`${name} · ${state}`)}" aria-label="${esc(`${name}, ${state}`)}">
    ${cls === "slept" ? icon("moon", "tdot slept") : `<span class="tdot ${cls}"></span>`}${tab.kind === "shell" ? icon("terminal", "tsh") : ""}<span class="tname">${esc(name)}</span>${badge}
    <button type="button" class="tx" tabindex="-1" data-act="close" data-id="${esc(tab.id)}" aria-label="${esc(t("탭 닫기"))}" title="${esc(t("탭 닫기"))}">${icon("close")}</button>
  </div>`;
}

function card(sym, head, body, buttons) {
  return `<div class="tcard"><div class="ticon">${icon(sym)}</div><h2>${esc(head)}</h2>${body ? `<p>${esc(body)}</p>` : ""}
    <div class="tacts">${buttons}</div></div>`;
}

const btn = (act, id, label, primary = false) =>
  `<button type="button" class="btn${primary ? " primary" : ""}" data-act="${act}" data-id="${esc(id)}">${esc(label)}</button>`;

function overHTML(tab, v) {
  if (!tab) return "";
  const id = tab.id, shell = tab.kind === "shell";
  if (v?.confirm) return card("warn", v.confirm.head, v.confirm.body, btn("force-close", id, t("닫기"), true) + btn("keep", id, t("취소")));
  switch (v?.state ?? "checking") {
    case "checking":
      return `<div class="tbusy">${esc(shell ? t("여는 중…") : t("다른 터미널에서 열려 있는지 확인하는 중…"))}</div>`;
    case "launching": {
      const m = S.snap?.models?.find(m => m.id === tab.model)?.name ?? tab.model;
      return `<div class="tbusy">${esc(t("%@ 로 여는 중…", m))}</div>`;
    }
    case "moving":
      return `<div class="tbusy">${esc(t("다른 터미널의 대화를 닫고 여기로 옮기는 중…"))}</div>`;
    case "failed":
      return card("warn", t("이 모델로 열 수 없어요"), v.message, btn("retry", id, t("다시 시도"), true) + btn("close", id, t("탭 닫기")));
    case "elsewhere":
      return card("terminal", t("이 대화는 다른 터미널에서 열려 있어요"),
        v.busy ? t("지금 작업 중이라 옮길 수 없어요. 작업이 끝나면 다시 확인해 주세요.")
          : t("여기로 옮기면 그쪽 Claude 를 닫고 같은 대화를 여기서 이어서 열어요. 대화 기록은 그대로예요."),
        (v.busy ? "" : btn("move", id, t("여기로 옮기기"), true)) + btn("recheck", id, t("다시 확인")));
    case "away":
      return card("terminal", t("이 탭은 다른 창에 열려 있어요"),
        t("Mac 앱이나 다른 CtxGraph 창이 이 탭을 보여 주고 있어요. 여기로 가져오면 그쪽에서는 떨어져요."),
        btn("take", id, t("여기로 가져오기"), true) + btn("close", id, t("탭 닫기")));
    case "dormant":
      if (v.slept) return `<div class="tbusy">${esc(t("쉬는 동안 잠재워 둔 대화를 이어서 여는 중…"))}</div>`;
      return card("moon", shell ? t("이 셸은 지금 꺼져 있어요") : t("이 대화는 지금 꺼져 있어요"),
        shell ? t("컴퓨터를 다시 켰거나 셸이 종료됐어요. 다시 열면 마지막 폴더에서 새 셸을 시작해요.")
          : t("컴퓨터를 다시 켰거나 앱이 꺼져 있는 동안 Claude 가 종료됐어요. 이어서 열면 같은 대화를 다시 시작해요."),
        btn("restart", id, shell ? t("다시 열기") : t("이어서 열기"), true) + btn("close", id, t("탭 닫기")));
    case "exited": {
      const code = v.code != null && v.code !== 0 ? t(" (코드 %d)", v.code) : "";
      return `<div class="texit" role="status"><span>${esc((shell ? t("셸이 종료됐어요") : t("대화가 종료됐어요")) + code)}</span>
        ${btn("restart", id, t("다시 열기"))}${btn("close", id, t("탭 닫기"))}</div>`;
    }
    default:
      return "";
  }
}

function emptyHTML() {
  return card("terminal", t("열린 터미널 없음"),
    t("«%@» 공간에 열린 탭이 없어요. 그래프에서 노드를 더블클릭하면 그 대화를 여기서 이어서 써요. 일반 셸도 열 수 있어요.", spaceName(S.space)),
    btn("shell", "", t("새 셸"), true));
}

// ── clicks ──

async function onClick(e) {
  const chip = e.target.closest("[data-tab]"), b = e.target.closest("[data-act]");
  if (!b) { if (chip) show(chip.dataset.tab); return; }
  const a = b.dataset.act, id = b.dataset.id;
  const tab = tabs.find(x => x.id === id), v = views.get(id);
  if (a === "shell") openShell();
  else if (a === "hide") togglePane(false);
  else if (a === "close") close(id);
  else if (a === "force-close") close(id, true);
  else if (a === "keep" && v) { v.confirm = null; renderTerms(); v.term.focus(); }
  else if (a === "restart" || a === "retry") restart(id);
  else if (a === "recheck" && tab) start(tab);
  else if (a === "take" && tab) start(tab);
  else if (a === "move" && tab && v?.pid) {
    v.state = "moving";
    renderTerms();
    const gone = await invoke("term_move_here", { pid: v.pid }).catch(() => false);
    if (!gone) {
      v.state = "elsewhere";
      renderTerms();
      on.notice?.(t("다른 터미널의 대화가 종료되지 않았어요. 그쪽에서 직접 닫아 주세요."));
      return;
    }
    start(tab, { here: true });
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
