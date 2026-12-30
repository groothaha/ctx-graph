// Same keys as the Swift app (Korean text with %@ / %lld / %d), English from app/Localization/en.py.
import { EN, PLURALS, KO_EXPLICIT } from "./en.js";

export let LANG = "ko";
export const missing = new Set();      // keys used here but not in en.py (checked by tools/check_i18n.py)

export function setLang(l) { LANG = l === "ko" ? "ko" : "en"; }

function fill(s, args) {
  let i = 0;
  return s.replace(/%(?:lld|ld|d|@|%)/g, m => (m === "%%" ? "%" : String(args[i++] ?? "")));
}

/** t("요약 v%lld", 3) → "요약 v3" / "summary v3" */
export function t(key, ...args) {
  if (LANG === "ko") return fill(KO_EXPLICIT[key] ?? key, args);
  const pl = PLURALS[key];
  if (pl) {
    const n = args.find(a => typeof a === "number");
    return fill(n === 1 ? pl[0] : pl[1], args);
  }
  const en = EN[key];
  if (en === undefined) { missing.add(key); return fill(key, args); }
  return fill(en, args);
}
