// GraphStore (read-only part) + FlowStatus + Flow, from the Swift app. Same rules, same data, no writes.
import { t } from "./i18n.js";
import { oneLine, clock, duration, now, ago } from "./fmt.js";
import { frameAt, NODE } from "./route.js";

export const MAIN = "main";
const SUMMARY_QUIET = 20, SUMMARY_COOLDOWN = 120;   // ctxgraph QUIET · COOLDOWN
export const AGENT_STALE = 86400;

export const S = {
  snap: null,
  allNodes: [], nodes: [], nodeIndex: new Map(), hereIndex: new Map(),
  labels: new Map(), placed: new Map(), links: [], visibleLinks: [], ghostLinks: [], ghosts: [],
  pairs: new Map(), spaces: [], space: MAIN,
  sessions: [], sessionIndex: new Map(),
  received: new Map(), activity: new Map(), agents: new Map(),
  arrivals: new Map(),            // link id → {version, at}: context that just went in (FlowStatus.arrivals)
  places: [], nodePlaces: new Map(), settings: {}, health: [],
  selection: null,                // {kind: "node"|"edge"|"agent", id}
  paused: null,                   // "off" | "stale" while the hooks can't deliver anything (setup.js)
  expandedAgents: new Set(),
  spaceChosen: false,
};

export const linkId = (src, dst) => `${src}>${dst}`;

/** the wave along a line and the glow after it, in seconds (FlowStatus.sweep / afterglow); CTXGRAPH_SLOWMO=<factor> slows
 *  both for screen checks and demo recordings */
export const MOTION = {
  slow: 1,
  get sweep() { return 0.95 * this.slow; },
  get afterglow() { return 1.7 * this.slow; },
  get life() { return this.sweep + this.afterglow; },
};
export const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
let loaded = false;               // the first snapshot only sets the baseline: nothing in it counts as just arrived
const pairKey = (x, y) => (x < y ? `${x}|${y}` : `${y}|${x}`);

export function sessionTitle(s) {
  if (s.agent_name) return s.agent_name;
  if (s.ai_title) return s.ai_title;
  if (s.first_prompt) return oneLine(s.first_prompt, 60);
  return s.session_id.slice(0, 8);
}

export function setSessions(rows) {
  const seen = new Set(), list = [];
  for (const r of rows) {
    if (!r.session_id || seen.has(r.session_id)) continue;
    seen.add(r.session_id);
    list.push(r);
  }
  S.sessions = list;
  S.sessionIndex = new Map(list.map(s => [s.session_id, s]));
}

/** reloadGraph. Returns the links whose receiver just got a new version (noteArrivals): [{id, version}] */
export function setSnapshot(snap) {
  S.snap = snap;
  const t0 = snap.now;
  const ns = snap.nodes.map(r => ({
    id: r.session_id, transcriptPath: r.transcript_path ?? "", cwd: r.cwd, label: r.label,
    x: r.x ?? 300, y: r.y ?? 200, summary: r.summary, delta: r.delta, version: r.summary_version ?? 0,
    summaryAt: r.summary_at, summaryError: r.summary_error, jobPending: r.job_started_at != null,
    summarizing: r.summarizing_at != null && t0 - r.summarizing_at < 600, modelID: r.model_id,
    writeLimited: !!r.write_limited, writeStrict: !!r.write_strict, spaces: [r.space ?? MAIN],
    srcSize: r.summary_src_size ?? 0, srcAt: r.summary_src_at,
  }));
  let sp = snap.spaces.map(r => ({ id: r.id, name: r.name ?? r.id, sort: r.sort ?? 0 }));
  if (!sp.length) sp = [{ id: MAIN, name: t("기본"), sort: 0 }];
  const known = new Set(ns.map(n => n.id)), spaceIDs = new Set(sp.map(s => s.id));
  const pl = new Map(), order = new Map();
  for (const r of snap.placements) {
    if (!known.has(r.session_id) || r.space == null) continue;
    let s = r.space;
    if (!spaceIDs.has(s)) s = MAIN;
    if (!pl.has(s)) pl.set(s, new Map());
    if (pl.get(s).has(r.session_id)) continue;
    pl.get(s).set(r.session_id, { x: r.x ?? 300, y: r.y ?? 200 });
    if (!order.has(r.session_id)) order.set(r.session_id, []);
    order.get(r.session_id).push(s);
  }
  for (const n of ns) {
    const o = order.get(n.id);
    if (o) {
      n.spaces = o;
      const p = pl.get(o[0]).get(n.id);
      n.x = p.x; n.y = p.y;
    } else {
      const s = spaceIDs.has(n.spaces[0]) ? n.spaces[0] : MAIN;
      n.spaces = [s];
      if (!pl.has(s)) pl.set(s, new Map());
      pl.get(s).set(n.id, { x: n.x, y: n.y });
    }
  }
  const lb = new Map();
  if (snap.schema >= 3) { for (const r of snap.labels) if (r.label) lb.set(r.session_id, r.label); }
  else { for (const n of ns) if (n.label) lb.set(n.id, n.label); }
  for (const n of ns) n.label = lb.get(n.id);
  S.labels = lb;
  S.placed = pl;
  const ls = snap.links.filter(r => r.src && r.dst).map(r => ({ src: r.src, dst: r.dst, id: linkId(r.src, r.dst) }));
  const ps = new Map();
  for (const l of ls) {
    const key = pairKey(l.src, l.dst);
    if (!ps.has(key)) {
      const [a, b] = l.src < l.dst ? [l.src, l.dst] : [l.dst, l.src];
      ps.set(key, { a, b, ab: false, ba: false });
    }
    if (l.src < l.dst) ps.get(key).ab = true; else ps.get(key).ba = true;
  }
  S.places = snap.places.map(p => ({ id: p.id, name: p.name ?? "", path: p.path, exists: p.exists }));
  const np = new Map();
  for (const r of snap.node_places) { if (!np.has(r.session_id)) np.set(r.session_id, new Set()); np.get(r.session_id).add(r.place_id); }
  S.nodePlaces = np;
  const ag = new Map();
  for (const r of snap.agents) {
    if (!r.agent_id || !r.session_id) continue;
    if (!ag.has(r.session_id)) ag.set(r.session_id, []);
    ag.get(r.session_id).push({
      id: r.agent_id, sessionID: r.session_id, parentAgent: r.parent_agent, kind: r.kind ?? "agent",
      description: r.description ?? r.agent_id, model: r.model, background: !!r.background, finished: !!r.finished,
      interrupted: !!r.interrupted, startedAt: r.started_at, lastAt: r.last_at, mtime: r.mtime ?? 0, path: r.path ?? "",
    });
  }
  S.agents = ag;
  S.settings = snap.settings ?? {};
  S.health = Object.keys(S.settings).filter(k => k.startsWith("health_") && S.settings[k]).sort().map(k => S.settings[k]);
  const rec = new Map();
  for (const r of snap.injections) rec.set(linkId(r.source, r.target), { version: r.version ?? 0, at: r.at ?? 0, srcAt: r.src_at });
  const fresh = noteArrivals(rec, snap.now);
  S.received = rec;
  S.activity = new Map(Object.entries(snap.activity ?? {}).map(([k, v]) => [k, { size: v.size, mtime: v.mtime, hasNew: v.has_new }]));
  S.spaces = sp;
  S.allNodes = ns;
  S.nodeIndex = new Map(ns.map(n => [n.id, n]));
  S.links = ls;
  S.pairs = ps;
  if (!S.spaceChosen) {
    const cur = S.settings.current_space;
    S.space = cur && sp.some(s => s.id === cur) ? cur : MAIN;
  }
  if (!sp.some(s => s.id === S.space)) S.space = MAIN;
  applySpace();
  return fresh;
}

/** a received version that is new or went up = context just went in (not on the first read, not for old records) */
function noteArrivals(rec, at) {
  const fresh = [];
  if (loaded) {
    for (const [id, r] of rec) {
      if (r.at > at - 15 && r.version > (S.received.get(id)?.version ?? -1)) fresh.push({ id, version: r.version });
    }
  }
  loaded = true;
  const t0 = now();
  for (const f of fresh) S.arrivals.set(f.id, { version: f.version, at: t0 });
  return fresh;
}

/** arrivals still on screen (the wave, then the glow); older ones are dropped */
export function arrival(id, at = now()) {
  const a = S.arrivals.get(id);
  if (!a) return null;
  if (at - a.at < MOTION.life) return a;
  S.arrivals.delete(id);
  return null;
}

/** screen checks: as if context had just gone into this link (FlowStatus.simulateArrival) */
export function simulateArrival(id, version) {
  S.arrivals.set(id, { version, at: now() });
  return [{ id, version }];
}

/** only the current workspace's nodes and links */
export function applySpace() {
  const at = S.placed.get(S.space) ?? new Map();
  const vs = [];
  for (const n of S.allNodes) {
    const p = at.get(n.id);
    if (p) vs.push({ ...n, x: p.x, y: p.y });
  }
  const here = new Set(vs.map(n => n.id));
  S.nodes = vs;
  S.hereIndex = new Map(vs.map(n => [n.id, n]));
  S.visibleLinks = S.links.filter(l => here.has(l.src) && here.has(l.dst));
  const [gs, gl] = layoutGhosts(vs, here);
  S.ghosts = gs;
  S.ghostLinks = gl;
  const sel = S.selection;
  if (sel?.kind === "edge" && !S.visibleLinks.some(l => l.id === sel.id) && !gl.some(l => l.id === sel.id)) S.selection = null;
  if (sel?.kind === "node" && !here.has(sel.id)) S.selection = null;
  if (sel?.kind === "agent") { const a = agent(sel.id); if (!a || !here.has(a.sessionID)) S.selection = null; }
}

function layoutGhosts(vs, here) {
  const cross = S.links.filter(l => here.has(l.src) !== here.has(l.dst));
  if (!cross.length) return [[], []];
  const pos = new Map(vs.map(n => [n.id, { x: n.x, y: n.y }]));
  const peers = new Map();
  for (const l of cross) {
    const sends = !here.has(l.src);
    const [g, h] = sends ? [l.src, l.dst] : [l.dst, l.src];
    const p = pos.get(h);
    if (!p) continue;
    if (!peers.has(g)) peers.set(g, { here: [], sends: false });
    peers.get(g).here.push(p);
    if (sends) peers.get(g).sends = true;
  }
  const anchors = new Map();
  for (const [g, v] of peers) {
    anchors.set(g, { x: v.here.reduce((s, p) => s + p.x, 0) / v.here.length, y: v.here.reduce((s, p) => s + p.y, 0) / v.here.length });
  }
  const grow = r => ({ x: r.x - 14, y: r.y - 14, w: r.w + 28, h: r.h + 28 });
  const hit = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  const taken = vs.map(n => grow(frameAt(n)));
  const out = [];
  const keys = [...peers.keys()].sort((p, q) => {
    const a = anchors.get(p), b = anchors.get(q);
    return a.x - b.x || a.y - b.y || (p < q ? -1 : p > q ? 1 : 0);
  });
  const rounded = v => (v < 0 ? -Math.round(-v) : Math.round(v));
  for (const g of keys) {
    const a = anchors.get(g), dir = peers.get(g).sends ? -1 : 1;
    let spot = null;
    search: for (const d of [dir, -dir]) {
      for (const row of [1, 2, 3]) {
        for (const col of [0, 1, -1, 2, -2]) {
          const p = { x: rounded(a.x + col * 280), y: rounded(a.y + d * row * 150) };
          if (!taken.some(r => hit(r, frameAt(p)))) { spot = p; break search; }
        }
      }
    }
    const p = spot ?? { x: rounded(a.x), y: rounded(a.y + dir * 150) };
    taken.push(grow(frameAt(p)));
    out.push({ id: g, x: p.x, y: p.y, space: spaceName(node(g)?.spaces[0]) });
  }
  return [out, cross];
}

// ── lookups ──
export const node = id => S.nodeIndex.get(id);
export const session = id => S.sessionIndex.get(id);
export const isHere = id => S.placed.get(S.space)?.has(id) ?? false;
export function title(id) {
  const l = S.labels.get(id);
  if (l) return l;
  const s = S.sessionIndex.get(id);
  if (s) return sessionTitle(s);
  return node(id) ? t("새 대화") : id.slice(0, 8);
}
export const sources = id => S.links.filter(l => l.dst === id).map(l => l.src);
export const targets = id => S.links.filter(l => l.src === id).map(l => l.dst);
export const spaceName = id => S.spaces.find(s => s.id === (id ?? MAIN))?.name ?? t("기본");
export const nodeCount = sp => S.placed.get(sp)?.size ?? 0;
export function otherSpaceName(id) {
  const n = node(id);
  if (!n || isHere(id)) return null;
  return spaceName(n.spaces[0]);
}
export const alsoIn = id => (node(id)?.spaces ?? []).filter(s => s !== S.space).map(spaceName);
export const isBusy = id => node(id)?.summarizing ?? false;
export function position(id) {
  const n = S.hereIndex.get(id);
  if (n) return { x: n.x, y: n.y };
  const g = S.ghosts.find(g => g.id === id);
  return g ? { x: g.x, y: g.y } : null;
}
export function pair(x, y) { return S.pairs.get(pairKey(x, y)); }
export function scope(sid) {
  if (!node(sid)?.writeLimited) return null;
  const ids = S.nodePlaces.get(sid) ?? new Set();
  return S.places.filter(p => ids.has(p.id));
}
export const placeTitle = p => p.name || p.path.split(/[\\/]/).filter(Boolean).pop() || p.path;

/** the folder most nodes here use (cards show the folder only when it differs) */
export function usualCwd(list) {
  const count = new Map();
  for (const c of list) if (c) count.set(c, (count.get(c) ?? 0) + 1);
  let best = null, bc = -1;
  for (const [k, v] of count) if (v > bc || (v === bc && k < best)) { best = k; bc = v; }
  return best;
}

/** the graph board: default board ∪ cards, plus a 3000pt margin */
export function worldRect() {
  const fs = [...S.nodes.map(frameAt), ...S.ghosts.map(frameAt)];
  let x0 = 0, y0 = 0, x1 = 3200, y1 = 2400;
  for (const f of fs) { x0 = Math.min(x0, f.x); y0 = Math.min(y0, f.y); x1 = Math.max(x1, f.x + f.w); y1 = Math.max(y1, f.y + f.h); }
  return { x: x0 - 3000, y: y0 - 3000, w: x1 - x0 + 6000, h: y1 - y0 + 6000 };
}

export function nodeAt(p) {
  for (let i = S.nodes.length - 1; i >= 0; i--) {
    const f = frameAt(S.nodes[i]);
    if (p.x >= f.x && p.x <= f.x + f.w && p.y >= f.y && p.y <= f.y + f.h) return S.nodes[i].id;
  }
  return null;
}

export function switchSpace(id) {
  if (id === S.space || !S.spaces.some(s => s.id === id)) return false;
  S.selection = null;
  S.space = id;
  S.spaceChosen = true;           // read-only: kept in this window, not written to settings
  applySpace();
  return true;
}

export function reveal(id) {
  const n = node(id);
  if (!n) return;
  if (!isHere(id)) switchSpace(n.spaces[0]);
  S.selection = { kind: "node", id };
}

// ── agents ──
export function agent(id) {
  for (const list of S.agents.values()) { const a = list.find(a => a.id === id); if (a) return a; }
  return null;
}
export function agentState(a, at = now()) {
  if (a.finished) return "done";
  const live = S.sessionIndex.get(a.sessionID)?.live_status != null;
  if (a.interrupted || !live || at - a.mtime >= AGENT_STALE) return "stopped";
  return "running";
}
export const kindLabel = a => (a.kind === "general-purpose" ? "general" : a.kind);
export const showAgents = () => S.settings.show_agents !== "0";
export const agentsWebFetch = () => S.settings.agents_webfetch === "1";

// ── context flow (Flow.swift) ──
export function flow(l) {
  const s = node(l.src);
  if (!s) return null;
  const r = S.received.get(l.id);
  const a = S.activity.get(l.src);
  const hasNew = a?.hasNew ?? false;
  const sourceLast = hasNew ? a?.mtime : (s.srcAt ?? s.summaryAt);
  const at = now();
  let eta = null, stage;
  if (s.version === 0) {
    if (s.summarizing || isBusy(s.id)) stage = "summarizing";
    else if (s.summaryError != null) stage = "failed";
    else stage = "noSummary";
  } else if (hasNew) {
    if (s.summarizing || isBusy(s.id)) stage = "summarizing";
    else if (s.jobPending) {
      stage = "scheduled";
      eta = Math.max((a?.mtime ?? at) + SUMMARY_QUIET, (s.summaryAt ?? 0) + SUMMARY_COOLDOWN);
    } else if (a?.mtime != null && at - a.mtime < 120) stage = "sourceActive";
    else stage = "stale";
  } else if (!r || r.version < s.version) stage = "ready";
  else stage = "delivered";
  // hooks off: whatever would be waiting or on its way is paused (a summary being made now, a failure and what
  // already arrived stay as they are)
  if (S.paused && !["summarizing", "failed", "delivered"].includes(stage)) { stage = "paused"; eta = null; }
  return new Flow(stage, s.version, r ?? null, sourceLast ?? null, s.srcAt ?? s.summaryAt ?? null, eta, S.paused);
}

export class Flow {
  constructor(stage, version, received, sourceLast, summaryUpTo, eta, why = null) {
    Object.assign(this, { stage, version, received, sourceLast, summaryUpTo, eta, why });
  }
  get done() { return this.stage === "delivered"; }
  get lag() {
    if (this.stage === "delivered") return 0;
    const r = this.received;
    if (!r) return null;
    const latest = this.sourceLast ?? this.summaryUpTo;
    if (r.srcAt == null || latest == null) return null;
    return Math.max(0, latest - r.srcAt);
  }
  short(at) {
    if (this.done) return t("✓ 최신");
    if (this.stage === "paused") return this.stageText(at, true);   // how far behind doesn't matter while nothing moves
    let head;
    if (!this.received) head = t("아직 안 받음");
    else if (this.lag != null) head = t("%@ 차", duration(this.lag));
    else head = t("v%lld 받음", this.received.version);
    return head + " · " + this.stageText(at, true);
  }
  tiny(at) {
    switch (this.stage) {
      case "delivered": return "✓";
      case "ready": return t("v%lld 대기", this.version);
      case "scheduled":
        if (this.eta == null) return t("대기");
        return this.eta - at > 1 ? clock(this.eta - at) : t("곧");
      case "summarizing": return t("요약 중");
      case "sourceActive": return t("진행 중");
      case "stale": return "!";
      case "failed": return t("실패");
      case "paused": return t("일시 정지");
      default: return "—";
    }
  }
  stageText(at, short = false) {
    switch (this.stage) {
      case "noSummary": return t("요약 없음");
      case "failed": return t("요약 실패");
      case "summarizing": return this.version === 0 ? t("요약 만드는 중") : t("요약 갱신 중");
      case "sourceActive": return short ? t("대화 진행 중") : t("보내는 쪽 대화가 진행 중 — 응답이 끝나면 요약을 갱신해요");
      case "scheduled": {
        if (this.eta == null) return t("요약 대기");
        const left = this.eta - at;
        return left > 1 ? t("요약까지 %@", clock(left)) : t("곧 요약");
      }
      case "stale": return short ? t("갱신 안 됨") : t("새 대화가 요약에 반영되지 않았어요 — '지금 요약'을 누르세요");
      case "ready": return short ? t("다음 메시지 때 v%lld", this.version) : t("v%lld 준비됨 — 받는 쪽에서 메시지를 보내면 들어가요", this.version);
      case "paused":
        if (this.why === "stale") return short ? t("멈춤: 훅을 고쳐야 해요") : t("훅이 예전 위치를 가리켜 멈췄어요 — 고치면 다시 흘러요");
        if (short) return t("멈춤: 훅 꺼짐");
        return this.version > 0 ? t("맥락 연결(훅)이 꺼져 있어 멈췄어요 — 켜면 v%lld 가 다음 메시지에 들어가요", this.version)
          : t("맥락 연결(훅)이 꺼져 있어 멈췄어요");
      default: return t("최신 내용까지 전달됨");
    }
  }
  /** CSS class for label text */
  get labelClass() {
    if (this.stage === "failed") return "c-fail";
    if (["ready", "scheduled", "summarizing"].includes(this.stage)) return "c-flow";
    return "c-meta";
  }
  get tagClass() {
    if (["ready", "summarizing"].includes(this.stage)) return "c-flow";
    if (["failed", "stale"].includes(this.stage)) return "c-fail";
    return "c-meta";
  }
  get urgency() {
    switch (this.stage) {
      case "failed": return 4e12;
      case "stale": return 3e12;
      case "paused": return 2.5e12;
      case "noSummary": return 2e12;
      case "ready": return -1;
      case "delivered": return -2;
      default: return this.lag ?? 1e12;
    }
  }
}

/** what hovering a line shows (PeekInfo): the two ends, what goes in with the next message (or went in last), the first
 *  lines of it, and how old it is. quiet = nothing new to deliver (dimmed) */
export function peekInfo(l, at = now()) {
  const src = node(l.src), f = flow(l);
  if (!src || !f) return null;
  const from = oneLine(title(l.src), 24), to = oneLine(title(l.dst), 24);
  const v = src.version, got = S.received.get(l.id);
  if (v === 0) return { from, to, state: f.stageText(at), quiet: true, lines: [], foot: t("요약이 생기면 다음 메시지부터 들어가요") };
  if (got?.version !== v) {
    // one version behind: only the changes go in; otherwise the whole summary. Paused: what would go in, dimmed
    const delta = got && got.version === v - 1 && src.delta, paused = f.stage === "paused";
    return {
      from, to, quiet: paused, paused,
      state: paused ? f.stageText(at) : delta ? t("다음 메시지에 들어가요 · 바뀐 부분만 (v%lld → v%lld)", v - 1, v) : t("다음 메시지에 들어가요 · 전체 요약 (v%lld)", v),
      lines: firstLines(delta || src.summary || ""),
      foot: t("요약 v%lld · %@ 대화까지", v, ago(src.srcAt ?? src.summaryAt)),
    };
  }
  return {
    from, to, quiet: true,
    state: f.done ? t("✓ 최신 내용까지 전달됨 (v%lld)", v) : t("받은 v%lld · %@", v, f.stageText(at, true)),
    lines: firstLines(src.summary ?? ""), foot: t("%@ 들어감", ago(got?.at)),
  };
}

/** a summary's first lines (no headings, tags or blank lines; list markers and bold marks taken off) */
function firstLines(text, n = 3) {
  return String(text).split(/\r?\n/).map(x => x.trim()).filter(x => x && !x.startsWith("#") && !x.startsWith("<")).slice(0, n)
    .map(x => oneLine(x.replace(/^[-*•·0-9.) ]+/, "").replaceAll("**", ""), 90)).filter(Boolean);
}

/** badge width estimate (10pt: Hangul ≈ 10.5, ASCII ≈ 6.2, plus padding) */
export function badgeWidth(s) {
  let w = 16;
  for (const ch of s) w += ch.codePointAt(0) < 128 ? 6.2 : 10.5;
  return w;
}

/** line style per stage (Trace.style) */
export function traceStyle(f) {
  switch (f?.stage) {
    case "ready": return { color: "var(--flow)", width: 2, dash: "", moving: false };
    case "summarizing": return { color: "var(--flow)", width: 1.5, dash: "4 4", moving: true };
    case "scheduled": case "sourceActive": return { color: "var(--pipe)", width: 1.5, dash: "2 4", moving: false };
    case "failed": case "stale": return { color: "var(--fail)", width: 1.5, dash: "3 3", moving: false };
    case "noSummary": return { color: "var(--pipe)", width: 1.5, dash: "1 4", moving: false };
    case "paused": return { color: "var(--pipe)", width: 1.5, dash: "5 4", moving: false };   // slack, unplugged
    default: return { color: "var(--pipe)", width: 1.5, dash: "", moving: false };
  }
}

export { NODE };
