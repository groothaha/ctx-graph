// Traces.swift ported as-is: right-angle routes from pin to pin, avoiding other cards, chevrons along the line.
export const NODE = { w: 252, h: 80 };
const CORNER = 10, STUB = 18, SPACING = 16;

const SIDES = {
  left: { dx: -1, dy: 0, h: true }, right: { dx: 1, dy: 0, h: true },
  top: { dx: 0, dy: -1, h: false }, bottom: { dx: 0, dy: 1, h: false },
};

export const frameAt = p => ({ x: p.x - NODE.w / 2, y: p.y - NODE.h / 2, w: NODE.w, h: NODE.h });
const inset = (r, d) => ({ x: r.x + d, y: r.y + d, w: r.w - 2 * d, h: r.h - 2 * d });
// CGRect.intersects: open overlap (touching edges don't count), empty rects never intersect
const intersects = (a, b) => a.w > 0 && a.h > 0 && b.w > 0 && b.h > 0 &&
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const hyp = (dx, dy) => Math.hypot(dx, dy);
// Swift .rounded(): halves go away from zero (Math.round sends -2.5 to -2)
const rounded = v => (v < 0 ? -Math.round(-v) : Math.round(v));

export class Route {
  constructor(points) { this.points = points; }
  get start() { return this.points[0]; }
  get end() { return this.points[this.points.length - 1]; }

  get segments() { return this.points.slice(1).map((q, i) => [this.points[i], q]); }

  /** SVG path with rounded corners */
  get d() {
    const pts = this.points;
    let s = `M${pts[0].x} ${pts[0].y}`;
    for (let i = 1; i < pts.length - 1; i++) {
      const a = pts[i - 1], c = pts[i], n = pts[i + 1];
      const l1 = hyp(c.x - a.x, c.y - a.y), l2 = hyp(n.x - c.x, n.y - c.y);
      const r = Math.min(CORNER, l1 / 2, l2 / 2);
      if (r < 0.5) { s += `L${c.x} ${c.y}`; continue; }
      s += `L${c.x - (c.x - a.x) / l1 * r} ${c.y - (c.y - a.y) / l1 * r}`;
      s += `Q${c.x} ${c.y} ${c.x + (n.x - c.x) / l2 * r} ${c.y + (n.y - c.y) / l2 * r}`;
    }
    const e = this.end;
    return s + `L${e.x} ${e.y}`;
  }

  /** label spot: middle of the longest segment, and that segment's length */
  get label() {
    let best = this.segments[0] ?? [this.start, this.end], bl = -1;
    for (const sg of this.segments) {
      const l = hyp(sg[1].x - sg[0].x, sg[1].y - sg[0].y);
      if (l > bl) { bl = l; best = sg; }   // the first of equal lengths, like Swift's max(by:)
    }
    const [a, b] = best;
    return { at: { x: rounded((a.x + b.x) / 2), y: rounded((a.y + b.y) / 2) }, room: hyp(b.x - a.x, b.y - a.y) };
  }

  /** chevrons about every 64pt on straight runs, skipping corners, pins and the label */
  chevrons(tag, tagHalf = 0) {
    const out = [], every = 64, skip = 16;
    for (const [a, b] of this.segments) {
      const l = hyp(b.x - a.x, b.y - a.y);
      if (l < 2 * skip + 6) continue;
      const u = { dx: (b.x - a.x) / l, dy: (b.y - a.y) / l };
      const n = Math.max(1, Math.trunc((l - 2 * skip) / every));
      for (let k = 0; k < n; k++) {
        const s = skip + (l - 2 * skip) * (k + 0.5) / n;
        const p = { x: a.x + u.dx * s, y: a.y + u.dy * s };
        if (tag && Math.abs(p.x - tag.x) < tagHalf + 12 && Math.abs(p.y - tag.y) < 14) continue;
        out.push([p, u]);
      }
    }
    return out;
  }

  chevronD(tag, tagHalf = 0, s = 3.6) {
    let d = "";
    for (const [c, u] of this.chevrons(tag, tagHalf)) {
      const tip = { x: c.x + u.dx * s * 0.8, y: c.y + u.dy * s * 0.8 };
      const nx = -u.dy, ny = u.dx;
      d += `M${tip.x - u.dx * s + nx * s} ${tip.y - u.dy * s + ny * s}L${tip.x} ${tip.y}` +
           `L${tip.x - u.dx * s - nx * s} ${tip.y - u.dy * s - ny * s}`;
    }
    return d;
  }

  /** distance from a point to the route (hover / click) */
  distance(q) {
    let m = Infinity;
    for (const [a, b] of this.segments) {
      const dx = b.x - a.x, dy = b.y - a.y, len2 = dx * dx + dy * dy;
      let v;
      if (len2 <= 0) v = hyp(q.x - a.x, q.y - a.y);
      else {
        const t = Math.max(0, Math.min(1, ((q.x - a.x) * dx + (q.y - a.y) * dy) / len2));
        v = hyp(q.x - (a.x + t * dx), q.y - (a.y + t * dy));
      }
      m = Math.min(m, v);
    }
    return m;
  }
}

/** which faces of the two cards (centers a → b) get the pins: the axis where the cards are further apart */
function sides(a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const gx = Math.abs(dx) - NODE.w, gy = Math.abs(dy) - NODE.h;
  let horizontal;
  if (gx >= 24 && (gy < 24 || gx >= gy)) horizontal = true;
  else if (gy >= 24) horizontal = false;
  else horizontal = Math.abs(dx) / NODE.w >= Math.abs(dy) / NODE.h;
  if (horizontal) return dx >= 0 ? ["right", "left"] : ["left", "right"];
  return dy >= 0 ? ["bottom", "top"] : ["top", "bottom"];
}

function horizontalRoute(a, b, s, boxes) {
  const clear = pts => {
    for (let i = 0; i + 1 < pts.length; i++) {
      const p = pts[i], q = pts[i + 1];
      const r = inset({ x: Math.min(p.x, q.x), y: Math.min(p.y, q.y), w: Math.abs(q.x - p.x), h: Math.abs(q.y - p.y) }, -0.5);
      if (boxes.some(bx => intersects(bx, r))) return false;
    }
    return true;
  };
  let fallback = null;
  if ((b.x - a.x) * s >= 2 * STUB) {
    if (Math.abs(b.y - a.y) < 1) {
      const straight = [a, { x: b.x, y: a.y }];
      if (clear(straight)) return straight;
      fallback = straight;
    } else {
      const lo = Math.min(a.x + s * STUB, b.x - s * STUB), hi = Math.max(a.x + s * STUB, b.x - s * STUB);
      const mid = rounded((a.x + b.x) / 2);
      let xs = [mid];
      for (const r of boxes) { xs.push(rounded(r.x - 1)); xs.push(rounded(r.x + r.w + 1)); }
      xs = xs.filter(x => x >= lo && x <= hi);
      xs = stableSort(xs, (p, q) => Math.abs(p - mid) - Math.abs(q - mid));
      for (const x of xs) {
        const pts = [a, { x, y: a.y }, { x, y: b.y }, b];
        if (clear(pts)) return pts;
      }
      fallback = [a, { x: mid, y: a.y }, { x: mid, y: b.y }, b];
    }
  }
  const x1 = a.x + s * STUB, x2 = b.x - s * STUB;
  const ymid = rounded((a.y + b.y) / 2);
  const lane = y => [a, { x: x1, y: a.y }, { x: x1, y }, { x: x2, y }, { x: x2, y: b.y }, b];
  let ys = [ymid];
  for (const r of boxes) { ys.push(rounded(r.y - 1)); ys.push(rounded(r.y + r.h + 1)); }
  ys = stableSort(ys, (p, q) => Math.abs(p - ymid) - Math.abs(q - ymid));
  for (const y of ys) if (clear(lane(y))) return lane(y);
  return fallback ?? lane(ymid);
}

// Swift's sort is introsort (not stable) but the inputs here have distinct keys except ties of equal distance;
// keep JS's stable order so the result is deterministic.
function stableSort(xs, cmp) { return xs.map((v, i) => [v, i]).sort((p, q) => cmp(p[0], q[0]) || p[1] - q[1]).map(p => p[0]); }

function between(p0, so, p3, si, obstacles) {
  const flip = !SIDES[so].h;
  const tr = p => (flip ? { x: p.y, y: p.x } : p);
  const boxes = obstacles.map(r => inset(flip ? { x: r.y, y: r.x, w: r.h, h: r.w } : r, -10));
  const s = so === "right" || so === "bottom" ? 1 : -1;
  return new Route(horizontalRoute(tr(p0), tr(p3), s, boxes).map(tr));
}

/** routes for every drawn link (link id → Route). cards = card ids on the board (lines don't pass under them) */
export function layout(links, pos, cards = []) {
  const frames = new Map();
  for (const id of cards) { const c = pos(id); if (c) frames.set(id, frameAt(c)); }
  const ends = new Map(), groups = new Map();
  const group = (key, center, side) => {
    if (!groups.has(key)) groups.set(key, { center, side, list: [] });
    return groups.get(key);
  };
  for (const l of links) {
    const a = pos(l.src), b = pos(l.dst);
    if (!a || !b) continue;
    const [so, si] = sides(a, b);
    ends.set(l.id, [so, si]);
    group(`${l.src}|${so}`, a, so).list.push({ link: l.id, out: true, other: b });
    group(`${l.dst}|${si}`, b, si).list.push({ link: l.id, out: false, other: a });
  }
  const p0 = new Map(), p3 = new Map();
  const w = NODE.w / 2, h = NODE.h / 2;
  for (const g of groups.values()) {
    const hz = SIDES[g.side].h;
    const list = g.list.slice().sort((x, y) => {
      const kx = hz ? x.other.y : x.other.x, ky = hz ? y.other.y : y.other.x;
      if (kx !== ky) return kx - ky;
      if (x.link !== y.link) return x.link < y.link ? -1 : 1;
      return (x.out ? 0 : 1) - (y.out ? 0 : 1);
    });
    const n = list.length;
    const span = (hz ? NODE.h : NODE.w) - 20;
    const gap = n > 1 ? Math.min(SPACING, span / (n - 1)) : 0;
    list.forEach((at, k) => {
      const off = (k - (n - 1) / 2) * gap;
      const v = SIDES[g.side];
      const p = hz ? { x: g.center.x + v.dx * w, y: rounded(g.center.y + off) }
                   : { x: rounded(g.center.x + off), y: g.center.y + v.dy * h };
      (at.out ? p0 : p3).set(at.link, p);
    });
  }
  const count = new Map();
  for (const l of links) {
    const e = ends.get(l.id);
    if (!e) continue;
    count.set(`${l.src}|${e[0]}`, groups.get(`${l.src}|${e[0]}`)?.list.length);
    count.set(`${l.dst}|${e[1]}`, groups.get(`${l.dst}|${e[1]}`)?.list.length);
  }
  const out = new Map();
  for (const l of links) {
    const e = ends.get(l.id);
    let a = p0.get(l.id), b = p3.get(l.id);
    if (!e || !a || !b) continue;
    a = { ...a }; b = { ...b };
    const [so, si] = e, hso = SIDES[so].h, hsi = SIDES[si].h;
    const off = hso ? b.y - a.y : b.x - a.x;
    if (off !== 0 && Math.abs(off) < 24) {
      const span = (hso ? NODE.h : NODE.w) / 2 - 10;
      const cs = pos(l.src), cd = pos(l.dst);
      if (count.get(`${l.src}|${so}`) === 1 && cs) {
        if (hso) a.y = Math.min(Math.max(b.y, cs.y - span), cs.y + span);
        else a.x = Math.min(Math.max(b.x, cs.x - span), cs.x + span);
      } else if (count.get(`${l.dst}|${si}`) === 1 && cd) {
        if (hsi) b.y = Math.min(Math.max(a.y, cd.y - span), cd.y + span);
        else b.x = Math.min(Math.max(a.x, cd.x - span), cd.x + span);
      }
    }
    const obstacles = [...frames].filter(([k]) => k !== l.src && k !== l.dst).map(([, v]) => v);
    out.set(l.id, between(a, so, b, si, obstacles));
  }
  return out;
}
