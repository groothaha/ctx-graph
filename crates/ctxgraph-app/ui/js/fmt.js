// Fmt (Models.swift, Flow.swift): relative times, durations, paths, one-line text.
import { t, LANG } from "./i18n.js";

export const env = { home: "", sep: "/" };
export const now = () => Date.now() / 1000;

let rtf = null;
function relative() {
  if (!rtf || rtf.lang !== LANG) {
    rtf = new Intl.RelativeTimeFormat(LANG === "ko" ? "ko" : "en", { style: "short", numeric: "always" });
    rtf.lang = LANG;
  }
  return rtf;
}

/** "3분 전" / "3 min. ago" (RelativeDateTimeFormatter, short) */
export function ago(ts) {
  if (!ts || ts <= 0) return "—";
  const s = now() - ts;
  if (s < 60) return t("방금");
  const a = s, sign = -1;
  const r = relative();
  if (a < 3600) return r.format(sign * Math.floor(a / 60), "minute");
  if (a < 86400) return r.format(sign * Math.floor(a / 3600), "hour");
  if (a < 7 * 86400) return r.format(sign * Math.floor(a / 86400), "day");
  if (a < 30 * 86400) return r.format(sign * Math.floor(a / (7 * 86400)), "week");
  if (a < 365 * 86400) return r.format(sign * Math.floor(a / (30 * 86400)), "month");
  return r.format(sign * Math.floor(a / (365 * 86400)), "year");
}

export function shortPath(p) {
  if (!p) return "?";
  const h = env.home;
  if (!h) return p;
  if (p === h) return "~";
  if (p.startsWith(h + "/") || p.startsWith(h + env.sep)) return "~" + p.slice(h.length);
  return p;
}

/** whitespace collapsed, at most n characters (… when cut) */
export function oneLine(s, n) {
  const x = String(s ?? "").split(/\s+/).filter(Boolean).join(" ");
  const chars = [...x];
  return chars.length <= n ? x : chars.slice(0, n - 1).join("") + "…";
}

/** 3초, 4분, 1시간 5분, 2일 */
export function duration(s) {
  s = Math.max(0, s);
  if (s < 60) return t("%lld초", Math.floor(s));
  if (s < 3600) return t("%lld분", Math.floor(s / 60));
  if (s < 86400) {
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
    return m > 0 ? t("%lld시간 %lld분", h, m) : t("%lld시간", h);
  }
  return t("%lld일", Math.floor(s / 86400));
}

/** 1:05 */
export function clock(s) {
  const v = Math.ceil(Math.max(0, s));
  return `${Math.floor(v / 60)}:${String(v % 60).padStart(2, "0")}`;
}

const pad = n => String(n).padStart(2, "0");
/** today 14:03:12, otherwise 11/04 20:14 */
export function time(ts) {
  const d = new Date(ts * 1000), today = new Date();
  if (d.toDateString() === today.toDateString()) return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** n with thousands separators (Int.formatted()) */
export const num = n => n.toLocaleString(LANG === "ko" ? "ko-KR" : "en-US");

export function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

export function basename(p) {
  const parts = String(p).split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? p;
}
