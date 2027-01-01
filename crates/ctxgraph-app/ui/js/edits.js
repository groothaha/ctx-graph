// Graph editing (step 4b): the Mac app's GraphStore actions — workspaces, cards, links, names — plus the
// context menus and dialogs that call them. Writes go through the `edit` command (src/edit.rs → the core's
// edit module, the same statements as GraphStore.swift); where a card lands is worked out here, as in Swift.
import { t } from "./i18n.js";
import { esc, oneLine, ago } from "./fmt.js";
import { S, MAIN, node, session, isHere, title, sessionTitle, sources, targets, spaceName, nodeCount, otherSpaceName,
         position, pair, worldRect, agent } from "./store.js";
import { frameAt, NODE } from "./route.js";
import { popup, pickMenu } from "./menu.js";

let invoke = null, on = {};
const isMac = navigator.platform.startsWith("Mac");
const launching = new Set();

/** handlers: refresh() re-reads the graph, notice(text), space(id) goes there, reveal(id), open(id) terminal,
 *  openNew({cwd, linkTo, model, at}), fit(), menuPoint() → world point of the last right-click, tabsIn(space),
 *  mergeTabs(from, into), moveTabs(ids, space) */
export function mountEdits(invokeFn, handlers) {
  invoke = invokeFn;
  on = handlers;
}

/** Run edit ops in one transaction, then refresh; on error show it and still refresh. Returns each op's result or null. */
export async function run(ops) {
  try {
    const out = await invoke("edit", { ops });
    await on.refresh?.();
    return out;
  } catch (e) {
    on.notice?.(String(e));
    await on.refresh?.();
    return null;
  }
}

// ── geometry (GraphStore: clamp, freeSpot, freeNear, place) ──

const round = v => Math.sign(v) * Math.round(Math.abs(v));          // Swift .rounded(): halves away from zero
const snap = p => ({ x: round(p.x), y: round(p.y) });
const hits = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const grow = (r, d) => ({ x: r.x - d, y: r.y - d, w: r.w + 2 * d, h: r.h + 2 * d });
const placedIn = sp => S.placed.get(sp) ?? new Map();
const kbd = i => (i < 9 ? ` (${isMac ? "⌘" : "Ctrl+"}${i + 1})` : "");

export function clamp(p) {
  const w = worldRect(), dx = NODE.w / 2 + 8, dy = NODE.h / 2 + 8;
  return snap({ x: Math.min(Math.max(p.x, w.x + dx), w.x + w.w - dx), y: Math.min(Math.max(p.y, w.y + dy), w.y + w.h - dy) });
}

function freeSpot(sp = S.space) {
  const there = [...placedIn(sp).values()].map(frameAt);
  for (let row = 0; row < 12; row++) {
    for (let col = 0; col < 6; col++) {
      const p = { x: 200 + col * 300, y: 130 + row * 160 };
      const r = { x: p.x - NODE.w / 2 - 20, y: p.y - NODE.h / 2 - 20, w: NODE.w + 40, h: NODE.h + 40 };
      if (!there.some(f => hits(f, r))) return p;
    }
  }
  return { x: 400, y: 300 };
}

/** nearest spot to p where a card overlaps no other (rings of 24pt outwards) */
export function freeNear(p, excluding) {
  const others = S.nodes.filter(n => n.id !== excluding).map(n => grow(frameAt(n), 12));
  const ok = q => !others.some(o => hits(o, frameAt(q)));
  if (ok(p)) return p;
  for (let ring = 1; ring <= 40; ring++) {
    const d = ring * 24, cands = [];
    for (let i = -ring; i <= ring; i++) {
      const s = i * 24;
      cands.push({ x: p.x + s, y: p.y - d }, { x: p.x + s, y: p.y + d }, { x: p.x - d, y: p.y + s }, { x: p.x + d, y: p.y + s });
    }
    let best = null, bd = Infinity;
    for (const c of cands) if (ok(c)) { const dd = Math.hypot(c.x - p.x, c.y - p.y); if (dd < bd) { bd = dd; best = c; } }
    if (best) return clamp(best);
  }
  return p;
}

/** the card under p (top-most), not counting `excluding` — CGRect.contains: max edges are outside */
export function nodeIDAt(p, excluding) {
  for (let i = S.nodes.length - 1; i >= 0; i--) {
    const n = S.nodes[i];
    if (n.id === excluding) continue;
    const f = frameAt(n);
    if (p.x >= f.x && p.x < f.x + f.w && p.y >= f.y && p.y < f.y + f.h) return n.id;
  }
  return null;
}

/** move / also-show: ops that put `ids` in `target` (below what's there when they'd overlap), and what moved */
function placeOps(ids, from, target, drop, keep) {
  const moving = [], done = [], ops = [];
  for (const id of ids) {
    const n = node(id);
    if (!n) continue;
    const src = from ?? (isHere(id) ? S.space : n.spaces[0]);
    const p = placedIn(src).get(id);
    if (src === target || !p) continue;
    if (placedIn(target).has(id)) {
      if (!keep) ops.push({ op: "node.unplace", id, space: src });
      done.push({ id, from: src });
    } else moving.push({ id, from: src, p });
  }
  if (!moving.length) return { ops, done };
  const movingIDs = new Set(moving.map(m => m.id));
  const there = [...placedIn(target)].filter(([k]) => !movingIDs.has(k)).map(([, v]) => frameAt(v));
  const minY = Math.min(...moving.map(m => m.p.y));
  let dx = 0, dy = 0;
  if (drop) { dx = drop.x - moving[0].p.x; dy = drop.y - moving[0].p.y; }
  else if (there.length) {
    const bottom = Math.max(...there.map(f => f.y + f.h / 2));
    const frames = moving.map(m => frameAt(m.p));
    if (there.some(tf => frames.some(f => hits(grow(f, 20), tf)))) dy = bottom + 170 - minY;
  }
  for (const m of moving) {
    ops.push({ op: "node.place", id: m.id, to: target, x: m.p.x + dx, y: m.p.y + dy, from: keep ? null : m.from });
    done.push({ id: m.id, from: m.from });
  }
  return { ops, done };
}

// ── workspaces ──

/** go to a workspace (main.js saves it as the current one) */
export function switchSpace(id) {
  if (id === S.space || !S.spaces.some(s => s.id === id)) return;
  on.space?.(id);
}

export function cycleSpace(d) {
  const i = S.spaces.findIndex(s => s.id === S.space);
  if (S.spaces.length < 2 || i < 0) return;
  switchSpace(S.spaces[((i + d) % S.spaces.length + S.spaces.length) % S.spaces.length].id);
}

async function createSpace(name, switchTo = true) {
  const r = await run([{ op: "space.create", name, fallback: t("공간 %lld", S.spaces.length + 1) }]);
  const id = r?.[0];
  if (id && switchTo) switchSpace(id);
  return id;
}
export const createSpaceNamed = name => createSpace(name);
export async function renameSpace(id, name) { if (id && name.trim()) await run([{ op: "space.rename", id, name }]); }
export async function moveSpaceBy(id, d) { if (id) await run([{ op: "space.move", id, d }]); }
export const deleteSpaceNow = id => deleteSpace(id);

export async function moveNodes(ids, target, drop, moveTabs = true) {
  const { ops, done } = placeOps(ids, null, target, drop, false);
  if (ops.length) await run(ops);
  if (moveTabs) on.moveTabs?.(done.map(m => m.id), target, done);
  return done;
}

export async function alsoShow(ids, target, drop) {
  const { ops } = placeOps(ids, null, target, drop, true);
  if (ops.length) await run(ops);
}

export async function setShown(id, sp, show) {
  const n = node(id);
  if (!n) return;
  if (show) {
    if (placedIn(sp).has(id)) return;
    await alsoShow([id], sp);
    on.notice?.(t("«%@» 공간에도 놓았어요%@", spaceName(sp), kbd(S.spaces.findIndex(s => s.id === sp))));
  } else {
    if (n.spaces.length < 2 || !placedIn(sp).has(id)) return;
    if (sp === S.space && S.selection?.kind === "node" && S.selection.id === id) S.selection = null;
    await run([{ op: "node.unplace", id, space: sp }]);
    on.notice?.(t("«%@» 공간에서 뺐어요", spaceName(sp)));
  }
}

const spaceActions = {
  async create(moving = [], keep = false) {
    const info = !moving.length
      ? t("공간마다 그래프와 터미널 탭·분할 배치가 따로 저장돼요. 공간을 바꿔도 다른 공간의 터미널은 계속 돌아요.")
      : keep ? t("고른 대화 %lld개를 새 공간에도 놓아요. 지금 공간에도 그대로 있어요.", moving.length)
        : t("고른 대화 %lld개와 그 터미널 탭을 새 공간으로 옮겨요.", moving.length);
    const name = await ask(t("새 작업 공간"), info, "", t("만들기"), t("예: 앱 개발, 퀀트 연구"));
    if (name == null) return;
    const id = await createSpace(name, !moving.length);
    if (!id || !moving.length) return;
    if (keep) await alsoShow(moving, id); else await moveNodes(moving, id);
    switchSpace(id);
  },
  async rename(id) {
    const name = await ask(t("작업 공간 이름"), "", spaceName(id), t("바꾸기"), t("예: 앱 개발, 퀀트 연구"));
    if (name) await renameSpace(id, name);
  },
  async delete(id) {
    if (id === MAIN) return;
    const n = nodeCount(id), k = on.tabsIn?.(id) ?? 0;
    const body = (n + k === 0 ? t("빈 공간이에요.")
      : t("이 공간의 대화 %lld개와 터미널 탭 %lld개는 «%@» 공간으로 옮겨져요.", n, k, spaceName(MAIN))) + t(" 대화나 터미널을 끄거나 지우지는 않아요.");
    if (!await confirmBox(t("«%@» 공간을 지울까요?", spaceName(id)), body, t("지우기"))) return;
    await deleteSpace(id);
  },
  move(ids, sp) {
    moveNodes(ids, sp.id).then(() => on.notice?.(t("«%@» 공간으로 옮겼어요%@", sp.name, kbd(S.spaces.findIndex(s => s.id === sp.id)))));
  },
};
export const createSpaceAsk = () => spaceActions.create();
export const renameSpaceAsk = id => spaceActions.rename(id ?? S.space);

/** delete a workspace: its cards and tabs go to `into` first (nothing is closed) */
async function deleteSpace(id, into = MAIN) {
  if (id === MAIN || id === into || !S.spaces.some(s => s.id === id)) return;
  const ids = S.allNodes.map(n => n.id).filter(x => placedIn(id).has(x));
  if (ids.length) {
    const { ops } = placeOps(ids, id, into, null, false);
    if (ops.length) await run(ops);
  }
  if (S.space === id) switchSpace(into);
  on.mergeTabs?.(id, into);
  await run([{ op: "space.delete", id }]);
}

// ── cards ──

/** add to the graph; already there: dropped → move it there (and show it here), else reveal it */
export async function addNode(id, at) {
  const n = node(id);
  if (n) {
    if (at) {
      if (!isHere(id)) await alsoShow([id], S.space);
      const p = freeNear(clamp(at), id);
      await run([{ op: "node.position", id, space: S.space, x: p.x, y: p.y }]);
      S.selection = { kind: "node", id };
      on.changed?.();
    } else on.reveal?.(id);
    return;
  }
  const s = session(id);
  if (!s) return;
  // the card goes in first, then moves out of the way of the others (Swift inserts, reloads, then moves)
  const spot = at ?? freeSpot();
  await run([{ op: "node.insert", id, path: s.path ?? "", cwd: s.cwd ?? null, space: S.space, x: spot.x, y: spot.y }]);
  if (at) {
    const p = freeNear(clamp(at), id);
    await run([{ op: "node.position", id, space: S.space, x: p.x, y: p.y }]);
  }
  S.selection = { kind: "node", id };
  on.changed?.();
}

/** dropped on a workspace row: add there, or also show there */
export async function addNodesToSpace(ids, sp) {
  let added = 0;
  for (const id of ids) {
    if (placedIn(sp).has(id)) continue;
    if (node(id)) await alsoShow([id], sp);
    else if (session(id)) { const p = freeSpot(sp); const s = session(id); await run([{ op: "node.insert", id, path: s.path ?? "", cwd: s.cwd ?? null, space: sp, x: p.x, y: p.y }]); }
    else continue;
    added++;
  }
  on.notice?.(added > 0 ? t("«%@» 공간에 넣었어요", spaceName(sp)) : t("이미 «%@» 공간에 있어요", spaceName(sp)));
}

/** a conversation started here: its card exists before its transcript does */
export async function addPendingNode(id, cwd, near, at) {
  let spot = at ? freeNear(clamp(at)) : freeSpot();
  if (!at && near) { const p = position(near); if (p) spot = freeNear(clamp({ x: p.x + 300, y: p.y })); }
  await run([{ op: "node.pending", id, cwd, space: S.space, x: spot.x, y: spot.y }]);
}

/** a dragged card lands */
export async function moveCard(id, p) {
  const c = clamp(p);
  const here = S.hereIndex.get(id);
  if (here) { here.x = c.x; here.y = c.y; }
  placedIn(S.space).set(id, c);
  await run([{ op: "node.position", id, space: S.space, x: c.x, y: c.y }]);
}

/** out of the graph — or only out of this workspace when it is in others too. Either can be undone */
export async function removeNode(id) {
  const others = (node(id)?.spaces ?? []).filter(s => s !== S.space);
  const name = oneLine(title(id), 30);
  if (S.selection?.kind === "node" && S.selection.id === id) S.selection = null;
  if (isHere(id) && others.length) {
    const out = await run([{ op: "snapshot", what: "placement", id, space: S.space }, { op: "node.unplace", id, space: S.space }]);
    removed(out?.[0], t("이 공간에서만 뺐어요 — %@ 공간에는 그대로 있어요", others.map(s => `«${spaceName(s)}»`).join(", ")));
    return;
  }
  const out = await run([{ op: "snapshot", what: "node", id }, { op: "node.remove", id }]);
  const links = out?.[0]?.links?.length ?? 0;
  removed(out?.[0], t("«%@» 를 그래프에서 뺐어요", name) + (links ? t(" · 연결 %lld개", links) : ""));
}

// ── undo for removals (the Mac app: GraphStore.removed / undoRemoval, Edit ▸ Undo) ──

const UNDO = { keep: 20, notice: 10_000 };
const undos = [];

/** a removal happened: rows = what it deleted (the batch's snapshot). The notice offers Undo for a while;
 *  ⌘Z / Ctrl+Z works after that too, back through the last UNDO.keep removals */
function removed(rows, text) {
  if (!rows) return;
  undos.push({ rows });
  if (undos.length > UNDO.keep) undos.shift();
  on.notice?.({ text, act: "undo", label: t("되돌리기"), info: true }, UNDO.notice);   // news, not a problem
}

export const canUndo = () => undos.length > 0;

/** × on the first-run tip: it doesn't come back (the Mac app reads the same setting) */
export async function hideHint() {
  S.settings.link_hint = "off";
  on.changed?.();
  await run([{ op: "setting", key: "link_hint", value: "off" }]);
}

export async function undo() {
  const u = undos.pop();
  if (!u) return false;
  if (await run([{ op: "restore", rows: u.rows }])) on.notice?.({ text: t("되돌렸어요"), info: true });
  return true;
}

export function deleteSelection() {
  const sel = S.selection;
  if (sel?.kind === "node") return removeNode(sel.id);
  if (sel?.kind === "edge") {
    const l = S.links.find(x => x.id === sel.id);
    S.selection = null;
    if (l) return unlink(l.src, l.dst);
  }
}

// ── links ──

export async function link(src, dst, select = true) {
  if (src === dst) return;
  await run([{ op: "link", src, dst }]);
  if (select) { S.selection = { kind: "edge", id: `${src}>${dst}` }; on.changed?.(); }
  ensureSummary(src);
}

export async function rewire(l, src, dst) {
  if (src === dst || (src === l.src && dst === l.dst)) return;
  await run([{ op: "rewire", src: l.src, dst: l.dst, newSrc: src, newDst: dst }]);
  S.selection = { kind: "edge", id: `${src}>${dst}` };
  on.changed?.();
  ensureSummary(src);
}

/** the whole direction between two cards: forward (from → to), backward, both */
export async function setDirection(from, to, dir) {
  await run([{ op: "direction", from, to, dir }]);
  if (dir !== "backward") ensureSummary(from);
  if (dir !== "forward") ensureSummary(to);
}

export const setLinked = (src, dst, yes) => (yes ? link(src, dst, false) : unlink(src, dst));
export async function unlink(src, dst) {
  const out = await run([{ op: "snapshot", what: "links", pairs: [[src, dst]] }, { op: "unlink", src, dst }]);
  if (out?.[0]?.links?.length) removed(out[0], t("«%@» → «%@» 연결을 끊었어요", oneLine(title(src), 20), oneLine(title(dst), 20)));
}
export async function unlinkPair(a, b) {
  const p = pair(a, b);
  if (p && S.selection?.kind === "edge" && [`${a}>${b}`, `${b}>${a}`].includes(S.selection.id)) S.selection = null;
  const out = await run([{ op: "snapshot", what: "links", pairs: [[a, b], [b, a]] }, { op: "unlink.pair", a, b }]);
  const n = out?.[0]?.links?.length ?? 0;
  if (n) removed(out[0], t(n > 1 ? "«%@» ⇄ «%@» 연결을 끊었어요" : "«%@» → «%@» 연결을 끊었어요",
    ...(n === 1 && out[0].links[0].src === b ? [b, a] : [a, b]).map(x => oneLine(title(x), 20))));
}

/** a card that sends context needs a summary; a new conversation gets one after its first turn (Stop hook) */
function ensureSummary(id) {
  const n = node(id);
  if (!session(id) || !n || n.version !== 0 || n.summarizing) return;
  summarize(id, false);
}

export async function summarize(id, force) {
  if (launching.has(id)) return;
  launching.add(id);
  on.refresh?.();
  try {
    const r = await invoke("summarize", { id, force });
    if (!r.ok && r.error) on.notice?.(t("요약하지 못했어요: %@", oneLine(r.error, 200)));
  } catch (e) {
    on.notice?.(t("요약하지 못했어요: %@", oneLine(String(e), 200)));
  } finally {
    launching.delete(id);
    on.refresh?.();
  }
}
export const isLaunching = id => launching.has(id);

// ── names ──

export async function setLabel(id, label) {
  const s = session(id);
  await run([{ op: "label", id, label, claudeTitle: s ? sessionTitle(s) : null }]);
}

export async function renameAsk(id) {
  const v = await ask(t("대화 이름"), t("그래프·대화 목록·터미널 탭, 그리고 다른 대화로 보내는 요약의 제목에 쓰여요. 비우면 Claude Code 가 붙인 이름으로 돌아가요."),
    title(id), t("바꾸기"), session(id) ? sessionTitle(session(id)) : "");
  if (v != null) await setLabel(id, v);
}

/** the model a conversation opens with; an open tab is opened again with it (asking first) */
export async function chooseModel(id, model) {
  if (on.hasTab?.(id)) return on.open?.(id, model);
  await run([{ op: "node.model", id, model }]);
}

/** `cd <folder> && claude --resume <id>` for another terminal (GraphStore.resumeCommand) */
export function resumeCommand(id) {
  const cwd = node(id)?.cwd ?? session(id)?.cwd ?? "~";
  const skip = S.settings.skip_permissions === "1" ? " --dangerously-skip-permissions" : "";
  const win = navigator.userAgent.includes("Windows");
  const q = win ? `"${cwd}"` : `'${cwd.replace(/'/g, "'\\''")}'`;
  return `cd ${win ? "/d " : ""}${q} && claude${skip} --resume ${id}`;
}

export async function copyResume(id) {
  try {
    await navigator.clipboard.writeText(resumeCommand(id));
    on.notice?.(t("이어하기 명령을 복사했어요"));
  } catch (e) {
    on.notice?.(String(e));
  }
}

// ── dialogs (NSAlert with a text field / a confirm) ──

let dlg = null;
function dialogEl() {
  if (dlg) return dlg;
  dlg = document.createElement("dialog");
  dlg.id = "ask";
  dlg.setAttribute("aria-labelledby", "ask-title");
  document.body.append(dlg);
  return dlg;
}

/** a text prompt; resolves the trimmed text, or null when cancelled */
export function ask(head, info, initial, ok, placeholder = "") {
  const d = dialogEl();
  d.innerHTML = `<form method="dialog">
    <h2 id="ask-title">${esc(head)}</h2>${info ? `<p>${esc(info)}</p>` : ""}
    <input name="v" type="text" value="${esc(initial)}" placeholder="${esc(placeholder)}" spellcheck="false" autocomplete="off" aria-label="${esc(head)}">
    <div class="acts"><button type="button" class="btn" value="cancel">${esc(t("취소"))}</button><button class="btn primary" value="ok">${esc(ok)}</button></div>
  </form>`;
  return show(d, () => d.querySelector("input").value.trim(), () => { const i = d.querySelector("input"); i.focus(); i.select(); });
}

export function confirmBox(head, body, ok) {
  const d = dialogEl();
  d.innerHTML = `<form method="dialog">
    <h2 id="ask-title">${esc(head)}</h2><p>${esc(body)}</p>
    <div class="acts"><button type="button" class="btn" value="cancel">${esc(t("취소"))}</button><button class="btn primary danger" value="ok">${esc(ok)}</button></div>
  </form>`;
  // Cancel has the focus: Enter or Space right after the question must not delete anything
  return show(d, () => true, () => d.querySelector('[value="cancel"]').focus()).then(v => v === true);
}

function show(d, value, focus) {
  return new Promise(resolve => {
    let result = null;
    d.querySelector('[value="cancel"]').addEventListener("click", () => d.close());
    d.querySelector("form").addEventListener("submit", e => { if (e.submitter?.value !== "cancel") result = value(); });
    d.addEventListener("close", () => resolve(result), { once: true });
    d.showModal();
    focus();
    testDialog = { el: d, ok: () => d.querySelector(".primary").click(), set: v => { const i = d.querySelector("input"); if (i) i.value = v; } };
  });
}
/** screen checks: answer the open dialog (dialog:<text> or dialog:) */
export let testDialog = null;

// ── context menus (GraphCanvas, Panels, Spaces) ──

const modelItems = act => (S.snap?.models ?? []).map(m => ({
  key: m.id, label: m.ready === false ? t("%@ — 키 필요", m.name) : m.name, enabled: m.ready !== false, act: () => act(m.id),
}));

function moveToSpaceItems(title_, ids, key) {
  const others = S.spaces.filter(s => s.id !== S.space);
  return { key, label: title_, items: [
    ...others.map(sp => ({ key: sp.id, label: sp.name, act: () => spaceActions.move(ids, sp) })),
    others.length ? { sep: true } : null,
    { key: "new", label: t("새 작업 공간으로…"), act: () => spaceActions.create(ids) },
  ] };
}

function alsoShowItems(id) {
  const others = S.spaces.filter(s => !placedIn(s.id).has(id));
  return { key: "also", label: t("다른 공간에도 놓기"), items: [
    ...others.map(sp => ({ key: sp.id, label: sp.name, act: () => setShown(id, sp.id, true) })),
    others.length ? { sep: true } : null,
    { key: "new", label: t("새 작업 공간에…"), act: () => spaceActions.create([id], true) },
  ] };
}

/** connected cards here (MoveToSpaceMenu "move the n connected") */
function component(id) {
  const here = new Set(S.nodes.map(n => n.id)), seen = new Set([id]), queue = [id];
  while (queue.length) {
    const cur = queue.pop();
    for (const l of S.links) {
      const o = l.src === cur ? l.dst : l.dst === cur ? l.src : null;
      if (o && here.has(o) && !seen.has(o)) { seen.add(o); queue.push(o); }
    }
  }
  return S.nodes.map(n => n.id).filter(x => seen.has(x));
}

export function nodeMenu(id) {
  const others = S.nodes.filter(n => n.id !== id);
  const group = component(id);
  return [
    { key: "open", label: t("터미널에서 열기"), act: () => on.open?.(id) },
    { key: "rename", label: t("이름 바꾸기…"), act: () => renameAsk(id) },
    { key: "model", label: t("다른 모델로 열기"), items: modelItems(m => on.open?.(id, m)) },
    { key: "newlinked", label: t("이 대화의 맥락을 받는 새 대화"), items: modelItems(m => on.openNew?.({ linkTo: id, model: m })) },
    { sep: true },
    { key: "send", label: t("맥락 보내기 →"), enabled: others.length > 0,
      items: others.map(m => ({ key: m.id, label: title(m.id), checked: targets(id).includes(m.id), act: () => setLinked(id, m.id, !targets(id).includes(m.id)) })) },
    { key: "receive", label: t("맥락 받아오기 ←"), enabled: others.length > 0,
      items: others.map(m => ({ key: m.id, label: title(m.id), checked: sources(id).includes(m.id), act: () => setLinked(m.id, id, !sources(id).includes(m.id)) })) },
    { key: "summarize", label: t("지금 요약"), act: () => summarize(id, true) },
    { key: "copy", label: t("이어하기 명령 복사"), act: () => copyResume(id) },
    { sep: true },
    moveToSpaceItems(t("작업 공간으로 옮기기"), [id], "move"),
    group.length > 1 ? moveToSpaceItems(t("연결된 %lld개 같이 옮기기", group.length), group, "movegroup") : null,
    alsoShowItems(id),
    { sep: true },
    { key: "remove", label: (node(id)?.spaces ?? []).some(s => s !== S.space) ? t("이 공간에서 빼기") : t("그래프에서 빼기"), act: () => removeNode(id) },
  ];
}

/** an agent chip under a card (AgentChip.contextMenu) */
export function agentMenu(id) {
  const a = agent(id);
  if (!a) return null;
  return [
    { key: "show", label: t("지시·보고 보기"), act: () => { S.selection = { kind: "agent", id }; on.changed?.(); } },
    { key: "log", label: isMac ? t("Finder 에서 기록 파일 보기") : t("기록 파일 보기"), enabled: !!a.path,
      act: () => invoke("reveal", { path: a.path }).catch(e => on.notice?.(String(e))) },
  ];
}

/** inspector: the model row's menu (a check on the one in use) */
export function modelMenu(id) {
  const cur = node(id)?.modelID ?? "claude";
  return modelItems(m => chooseModel(id, m)).map(it => ({ ...it, checked: it.key === cur }));
}

/** inspector: the workspace row's menu — a check = shown there (the last one can't be turned off) */
export function spacesMenu(id) {
  const on_ = new Set(node(id)?.spaces ?? []);
  return [
    ...S.spaces.map(sp => ({ key: sp.id, label: sp.name, checked: on_.has(sp.id), enabled: !(on_.has(sp.id) && on_.size === 1),
      act: () => setShown(id, sp.id, !on_.has(sp.id)) })),
    { sep: true },
    moveToSpaceItems(t("작업 공간으로 옮기기"), [id], "move"),
  ];
}

/** inspector: "…" next to Open in Terminal */
export function moreMenu(id) {
  return [
    { key: "newlinked", label: t("이 대화의 맥락을 받는 새 대화"), items: modelItems(m => on.openNew?.({ linkTo: id, model: m })) },
    { key: "copy", label: t("이어하기 명령 복사"), act: () => copyResume(id) },
  ];
}

export function edgeMenu(l) {
  const rev = S.links.some(x => x.src === l.dst && x.dst === l.src);
  return [
    { key: "flip", label: t("방향 뒤집기"), enabled: !rev, act: () => rewire(l, l.dst, l.src) },
    { key: "reverse", label: rev ? t("반대 방향 끊기 (한쪽만)") : t("반대 방향도 추가 (양방향)"), act: () => setLinked(l.dst, l.src, !rev) },
    { sep: true },
    { key: "unlink", label: t("이 화살표 끊기"), act: () => unlink(l.src, l.dst) },
  ];
}

export function ghostMenu(g) {
  return [
    { key: "reveal", label: t("«%@» 공간에서 보기", spaceName(node(g.id)?.spaces?.[0])), act: () => on.reveal?.(g.id) },
    { key: "here", label: t("이 공간에도 놓기"), act: () => alsoShow([g.id], S.space, { x: g.x, y: g.y }) },
  ];
}

export function canvasMenu(at) {
  const recent = S.sessions.filter(s => !isHere(s.session_id)).slice(0, 12);
  return [
    { key: "add", label: t("여기에 대화 추가"), items: [
      ...recent.map(s => ({ key: s.session_id, label: title(s.session_id) + " · " + ago(s.mtime)
        + (otherSpaceName(s.session_id) ? t(" · «%@» 공간에도 있음", otherSpaceName(s.session_id)) : ""), act: () => addNode(s.session_id, at) })),
      recent.length ? { sep: true } : null,
      { key: "find", label: t("대화 찾아서 추가…"), act: () => on.findToAdd?.(at) },
    ] },
    { key: "new", label: t("여기서 새 대화"), items: modelItems(m => on.openNew?.({ model: m, at })) },
    { sep: true },
    { key: "fit", label: t("노드 전부 보기"), act: () => on.fit?.() },
  ];
}

export function spaceMenu(sp) {
  const i = S.spaces.findIndex(s => s.id === sp.id);
  return [
    sp.id !== S.space ? { key: "go", label: t("이 공간으로 가기"), act: () => switchSpace(sp.id) } : null,
    { key: "rename", label: t("이름 바꾸기…"), act: () => spaceActions.rename(sp.id) },
    { key: "up", label: t("위로"), enabled: i > 0, act: () => moveSpaceBy(sp.id, -1) },
    { key: "down", label: t("아래로"), enabled: i < S.spaces.length - 1, act: () => moveSpaceBy(sp.id, 1) },
    { sep: true },
    { key: "delete", label: t("지우기…"), enabled: sp.id !== MAIN, act: () => spaceActions.delete(sp.id) },
  ];
}

export function rowMenu(sid) {
  const elsewhere = otherSpaceName(sid), n = node(sid);
  const more = S.spaces.filter(s => s.id !== S.space && !placedIn(s.id).has(sid));
  return [
    ...(elsewhere ? [
      { key: "reveal", label: t("«%@» 공간에서 보기", elsewhere), act: () => on.reveal?.(sid) },
      { key: "here", label: t("이 공간에도 놓기"), act: async () => { await alsoShow([sid], S.space); on.reveal?.(sid); } },
      n?.spaces.length === 1 ? { key: "movehere", label: t("이 공간으로 옮기기"), act: () => moveNodes([sid], S.space) } : null,
    ] : [{ key: "add", label: isHere(sid) ? t("그래프에서 보기") : t("그래프에 추가"), act: () => addNode(sid) }]),
    { key: "addopen", label: t("그래프에 추가하고 터미널에서 열기"), act: async () => { await addNode(sid); on.open?.(sid); } },
    more.length ? { key: "spaces", label: n ? t("다른 공간에도 놓기") : t("다른 공간에 추가"),
      items: more.map(sp => ({ key: sp.id, label: sp.name, act: () => addNodesToSpace([sid], sp.id) })) } : null,
    { key: "rename", label: t("이름 바꾸기…"), act: () => renameAsk(sid) },
  ];
}

/** screen checks: menu:<kind>:<target>|<key>|<key>… (kind node, edge, ghost, canvas, space, row) */
export function testMenu(spec) {
  const [head, ...path] = spec.split("|");
  const [kind, target = ""] = head.split(":");
  const byPrefix = list => list.find(x => x.id.startsWith(target));
  let items = null;
  if (kind === "node") { const n = byPrefix(S.nodes); if (n) items = nodeMenu(n.id); }
  else if (kind === "edge") { const [a, b] = target.split(">"); const l = S.links.find(x => x.src.startsWith(a) && x.dst.startsWith(b)); if (l) items = edgeMenu(l); }
  else if (kind === "ghost") { const g = byPrefix(S.ghosts); if (g) items = ghostMenu(g); }
  else if (kind === "canvas") { const [x, y] = target.split(",").map(Number); items = canvasMenu({ x, y }); }
  else if (kind === "space") { const sp = S.spaces.find(s => s.name === target || s.id === target); if (sp) items = spaceMenu(sp); }
  else if (kind === "row") { const s = S.sessions.find(x => x.session_id.startsWith(target)); if (s) items = rowMenu(s.session_id); }
  else if (kind === "agent") { const a = [...S.agents.values()].flat().find(x => x.id.startsWith(target)); if (a) items = agentMenu(a.id); }
  else if (kind === "model" || kind === "spaces" || kind === "more") {
    const n = byPrefix(S.allNodes);
    if (n) items = (kind === "model" ? modelMenu : kind === "spaces" ? spacesMenu : moreMenu)(n.id);
  }
  return items ? pickMenu(items, path) : false;
}
