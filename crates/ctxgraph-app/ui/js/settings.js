// Settings (⌘, / Ctrl+,): the Mac app's Settings.swift — Claude Code (setup.js), Models, API Keys, Terminal and,
// once experimental features are on or a folder is listed, Folders. Every value lives where the Mac app keeps it
// (the settings, models and places tables, keys.json), so either app reads what the other wrote.
import { t, LANG } from "./i18n.js";
import { esc, shortPath } from "./fmt.js";
import { icon } from "./icons.js";
import { S, node, placeTitle } from "./store.js";
import { hooksTabHTML, updatesTabHTML, act as setupAct, refreshSetup, loadUsage, setSetting, onSetupChange } from "./setup.js";
import { run, confirmBox } from "./edits.js";
import { upd } from "./update.js";

const isMac = navigator.userAgent.includes("Mac");
export const BUILTIN = new Set(["claude", "claude-opus", "claude-sonnet", "claude-haiku"]);
const PROVIDERS = ["subscription", "openrouter", "anthropic", "custom"];
const KEYS = ["openrouter", "anthropic", "custom"];

let invoke = null, on = {}, dialog = null;
/** tab · prefs_info (key status, keys.json, orc files) · the profile being edited · the last connection test */
const P = { tab: "hooks", info: null, sel: null, draft: null, test: null, testing: false };

export function mountSettings(invokeFn, handlers) {
  invoke = invokeFn;
  on = handlers;
  dialog = document.createElement("dialog");
  dialog.id = "settings";
  dialog.setAttribute("aria-labelledby", "settings-title");
  document.body.append(dialog);
  dialog.addEventListener("click", e => {
    if (e.target === dialog) return dialog.close();   // the backdrop
    const b = e.target.closest("[data-act]");
    if (b && !b.disabled) act(b);
  });
  dialog.addEventListener("change", onChange);
  dialog.addEventListener("input", onInput);
  dialog.addEventListener("keydown", e => {
    if (e.key === "Enter" && e.target.matches("input[data-save], input[data-place]")) { e.preventDefault(); e.target.blur(); }
    else if (e.key === "Enter" && e.target.matches("input[data-key]")) { e.preventDefault(); saveKey(e.target.dataset.key); }
    else if (e.key === "Enter" && e.target.closest(".prof-edit") && e.target.matches("input")) { e.preventDefault(); saveDraft(); }
    else if ((e.key === "ArrowRight" || e.key === "ArrowLeft") && e.target.matches('[role="tab"]')) {
      const tabs = [...dialog.querySelectorAll('[role="tab"]')], i = tabs.indexOf(e.target);
      const next = tabs[(i + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
      showTab(next.dataset.tab);
      dialog.querySelector(`[role="tab"][data-tab="${next.dataset.tab}"]`)?.focus();
    }
  });
  // text fields save when left (the Mac app's onSubmit and onDisappear)
  dialog.addEventListener("focusout", e => {
    const i = e.target;
    if (i.matches?.("input[data-save]")) saveField(i);
    else if (i.matches?.("input[data-place]")) renamePlace(i);
  });
  dialog.addEventListener("close", () => flushFields());
  onSetupChange(() => { if (dialog.open && P.tab === "hooks") render(); });
  loadInfo();
}

/** Open on a tab: hooks | models | keys | terminal | places */
export async function openSettings(tab) {
  if (tab) P.tab = tab;
  if (P.tab === "places" && !placesShown()) P.tab = "hooks";
  render();
  dialog.showModal();
  dialog.querySelector('[role="tab"][aria-selected="true"]')?.focus();
  refreshSetup();
  loadUsage().then(() => { if (dialog.open && P.tab === "hooks") render(); });
  await loadInfo();
}

/** after each snapshot: profiles, folders and settings may have changed (here or in the Mac app). Redraws only
 *  when they did, so an open list or a half-typed field isn't rebuilt every two seconds. */
let lastSig = "";
export function settingsChanged() {
  if (!dialog?.open) return;
  const sig = JSON.stringify([S.snap?.models, S.snap?.places, S.snap?.node_places, S.settings, upd]);
  if (sig !== lastSig) { lastSig = sig; render(); }
}

export const settingsOpen = () => !!dialog?.open;

async function loadInfo() {
  try { P.info = await invoke("prefs_info"); } catch { P.info = null; }
  if (dialog.open) render();
}

const placesShown = () => S.settings.experimental === "1" || S.places.length > 0;

function showTab(tab) {
  flushFields();
  P.tab = tab;
  render();
}

// ── what the settings mean (GraphStore: defaultModelID, summaryModelID, isReady; TerminalManager: face, fontSize) ──

const models = () => S.snap?.models ?? [];
const model = id => models().find(m => m.id === id);
export const defaultModelID = () => model(S.settings.default_model)?.id ?? "claude";
export const summaryModelID = () => model(S.settings.summary_model)?.id ?? "claude-haiku";
const keySaved = k => !!P.info?.keys?.[k];
/** the Mac app's isReady, for a profile being edited (saved ones carry `ready` from Rust) */
function ready(m) {
  if (m.provider === "subscription") return true;
  if (m.provider === "custom" && (m.baseURL ?? S.settings.custom_base_url ?? "") === "") return false;
  return keySaved(m.provider) && !!(m.model ?? "");
}
export function termFace() {
  const f = S.settings.term_face;
  return f === "d2coding" || f === "system" ? f : (LANG === "ko" ? "d2coding" : "system");
}
export function termSize() {
  const v = parseFloat(S.settings.term_font);
  return Number.isFinite(v) ? Math.min(Math.max(v, 9), 28) : 13;
}
export function setTermSize(v) {
  setSetting("term_font", String(Math.trunc(Math.min(Math.max(v, 9), 28))));
}
/** ctxgraph sandbox_key: none | p:<sorted folder ids>, only in strict mode */
export function sandboxKey(sid) {
  const n = node(sid);
  if (!n?.writeStrict || !n.writeLimited) return "none";
  const ids = [...(S.nodePlaces.get(sid) ?? [])].filter(id => S.places.some(p => p.id === id)).sort((a, b) => a - b);
  return "p:" + ids.join(",");
}
export const placeUsage = id => [...S.nodePlaces.values()].filter(s => s.has(id)).length;

// ── events ──

async function act(b) {
  const a = b.dataset.act;
  if (setupAct(b)) return;
  if (a === "settings-close") dialog.close();
  else if (a === "tab") showTab(b.dataset.tab);
  else if (a === "prof") selectProfile(b.dataset.id);
  else if (a === "prof-add") addProfile();
  else if (a === "prof-del") deleteProfile();
  else if (a === "prof-save") saveDraft();
  else if (a === "prof-test") testDraft();
  else if (a === "orc") importOrc(b.dataset.key === "1");
  else if (a === "key-save") saveKey(b.dataset.key);
  else if (a === "key-clear") setKey(b.dataset.key, "");
  else if (a === "size") setTermSize(termSize() + Number(b.dataset.d));
  else if (a === "place-add") addFolders();
  else if (a === "place-reveal") invoke("reveal", { path: b.dataset.path }).catch(e => on.notice?.(String(e)));
  else if (a === "place-remove") removePlace(Number(b.dataset.id));
}

function onChange(e) {
  const i = e.target;
  if (i.dataset.setting && i.type === "checkbox") setSetting(i.dataset.setting, i.checked ? "1" : "0");
  else if (i.dataset.setting) setSetting(i.dataset.setting, i.value);
  else if (i.dataset.draft === "provider" && P.draft) { P.draft.provider = i.value; P.test = null; render(); }
}

function onInput(e) {
  const i = e.target;
  if (i.dataset.draft && P.draft && i.dataset.draft !== "provider") P.draft[i.dataset.draft] = i.value;
  else if (i.dataset.key) {
    const btn = dialog.querySelector(`[data-act="key-save"][data-key="${i.dataset.key}"]`);
    if (btn) btn.disabled = !i.value.trim();
  }
}

function saveField(i) {
  const k = i.dataset.save;
  if ((S.settings[k] ?? "") !== i.value) setSetting(k, i.value);
}

function flushFields() {
  for (const i of dialog?.querySelectorAll("input[data-save]") ?? []) saveField(i);
  for (const i of dialog?.querySelectorAll("input[data-place]") ?? []) renamePlace(i);
}

// ── models ──

function selectProfile(id) {
  const m = model(id);
  P.sel = id;
  P.draft = m ? { id: m.id, name: m.name ?? "", provider: m.provider, model: m.model ?? null, smallModel: m.small_model ?? null,
                  baseURL: m.base_url ?? null, sort: m.sort ?? 0 } : null;
  P.test = null;
  render();
  dialog.querySelector(`[data-act="prof"][data-id="${CSS.escape(id)}"]`)?.focus();
}

const saveOp = d => ({ op: "model.save", id: d.id, name: d.name, provider: d.provider, model: d.model ?? "",
                       smallModel: d.smallModel ?? "", baseURL: d.baseURL ?? "", sort: d.sort });

async function saveDraft() {
  if (!P.draft || lockedDraft()) return;
  await run([saveOp(P.draft)]);
}

async function addProfile() {
  let n = 1;
  while (model(`my-${n}`)) n++;
  const d = { id: `my-${n}`, name: t("새 모델 %lld", n), provider: "openrouter", model: "", smallModel: null, baseURL: null, sort: 200 + n };
  await run([saveOp(d)]);
  P.sel = d.id; P.draft = d; P.test = null;
  render();
  dialog.querySelector('.prof-edit [data-draft="name"]')?.focus();
}

async function deleteProfile() {
  if (!P.sel || BUILTIN.has(P.sel)) return;
  await run([{ op: "model.delete", id: P.sel }]);
  P.sel = null; P.draft = null; P.test = null;
  render();
}

async function testDraft() {
  if (!P.draft) return;
  await run([saveOp(P.draft)]);
  P.testing = true; P.test = null;
  render();
  try { P.test = await invoke("test_model", { id: P.draft.id }); } catch (e) { P.test = String(e); }
  P.testing = false;
  if (dialog.open) render();
}

async function importOrc(withKey) {
  try { on.notice?.(await invoke("import_orc", { key: withKey })); } catch (e) { on.notice?.(String(e)); }
  await on.refresh?.();
  await loadInfo();
}

const lockedDraft = () => P.draft?.id === "claude";

// ── keys ──

async function setKey(name, value) {
  try { on.notice?.(await invoke("set_key", { name, value })); } catch (e) { on.notice?.(String(e)); }
  await loadInfo();
  await on.refresh?.();   // which profiles are ready
}

function saveKey(name) {
  const i = dialog.querySelector(`input[data-key="${name}"]`);
  const v = i?.value.trim() ?? "";
  if (!v) return;
  i.value = "";
  setKey(name, v);
}

// ── folders ──

async function addFolders() {
  let paths = [];
  try { paths = await invoke("pick_folders", { title: t("추가"), start: null }); } catch (e) { on.notice?.(String(e)); }
  if (paths.length) await run(paths.map(path => ({ op: "place.add", path })));
}

function renamePlace(i) {
  const id = Number(i.dataset.place), p = S.places.find(x => x.id === id);
  if (p && i.value !== p.name) { p.name = i.value; run([{ op: "place.rename", id, name: i.value }]); }
}

async function removePlace(id) {
  const p = S.places.find(x => x.id === id), used = placeUsage(id);
  if (!p) return;
  if (used > 0 && !await confirmBox(t("«%@» 를 목록에서 뺄까요?", placeTitle(p)),
    t("이 폴더를 고른 대화 %lld개에서도 빠져요. 그 대화들은 남은 작업 폴더만 쓰게 돼요.", used), t("빼기"))) return;
  await run([{ op: "place.remove", id }]);
}

// ── drawing ──

const TABS = () => [
  ["hooks", "graph", "Claude Code"], ["models", "cpu", t("모델")], ["keys", "key", t("API 키")],
  ["terminal", "terminal", t("터미널")], ...(placesShown() ? [["places", "folder", t("폴더")]] : []),
  ["updates", "reload", t("업데이트")],
];

function render() {
  // keep the field being typed in (value, caret) across a redraw
  const f = document.activeElement, keep = dialog.contains(f) ? f.dataset?.keep : null;
  const kept = keep ? { v: f.value, a: f.selectionStart, b: f.selectionEnd } : null;
  // and keys typed but not saved yet (key fields always draw empty)
  const typed = [...dialog.querySelectorAll("input[data-key]")].filter(i => i.value).map(i => [i.dataset.key, i.value]);
  const body = P.tab === "models" ? modelsHTML() : P.tab === "keys" ? keysHTML() : P.tab === "terminal" ? terminalHTML()
    : P.tab === "places" ? placesHTML() : P.tab === "updates" ? updatesTabHTML() : hooksTabHTML();
  dialog.innerHTML = `
    <header class="shead">
      <h2 id="settings-title">${esc(t("설정"))}</h2>
      <div class="stabs" role="tablist" aria-label="${esc(t("설정"))}">${TABS().map(([id, ic, label]) =>
        `<button type="button" role="tab" class="stab${P.tab === id ? " on" : ""}" data-act="tab" data-tab="${id}" aria-selected="${P.tab === id}" aria-controls="settings-body" tabindex="${P.tab === id ? 0 : -1}">${icon(ic)}${esc(label)}</button>`).join("")}</div>
      <button type="button" class="close" data-act="settings-close" aria-label="${esc(t("닫기"))}">${icon("close")}</button>
    </header>
    <div class="sbody" id="settings-body" role="tabpanel" aria-labelledby="settings-title">${body}</div>`;
  for (const [name, v] of typed) {
    const i = dialog.querySelector(`input[data-key="${name}"]`), b = dialog.querySelector(`[data-act="key-save"][data-key="${name}"]`);
    if (i) i.value = v;
    if (b) b.disabled = !v.trim();
  }
  if (keep) {
    const i = dialog.querySelector(`[data-keep="${CSS.escape(keep)}"]`);
    if (i) { i.value = kept.v; i.focus(); try { i.setSelectionRange(kept.a, kept.b); } catch { /* not a text field */ } }
  }
}

const btn = (act, label, { disabled = false, primary = false, danger = false, attrs = "" } = {}) =>
  `<button type="button" class="btn${primary ? " primary" : ""}${danger ? " danger" : ""}" data-act="${act}"${disabled ? " disabled" : ""} ${attrs}>${esc(label)}</button>`;

const modelLabel = m => (m.ready ? m.name : t("%@ (키 필요)", m.name));

function modelsHTML() {
  const ms = models(), opts = cur => ms.map(m => `<option value="${esc(m.id)}"${m.id === cur ? " selected" : ""}>${esc(modelLabel(m))}</option>`).join("");
  if (P.sel && !model(P.sel)) { P.sel = null; P.draft = null; }
  const list = ms.map(m => `<button type="button" class="prof${m.id === P.sel ? " on" : ""}" role="option" aria-selected="${m.id === P.sel}" data-act="prof" data-id="${esc(m.id)}">
      <span class="pname">${esc(m.name)}</span>${m.ready ? "" : `<span class="pkey" title="${esc(t("API 키가 없어요"))}" aria-label="${esc(t("API 키가 없어요"))}">${icon("keySlash")}</span>`}</button>`).join("");
  const orc = P.info?.orc_aliases ? btn("orc", t("orc 별칭 가져오기"), { attrs: `title="${esc(t("~/.config/openrouter/or.zsh 의 OR_MODELS 를 OpenRouter 프로필로"))}"` }) : "";
  return `
    <section class="sgroup">
      <div class="scard">
        <label class="srow field"><span class="sl">${esc(t("새 대화 기본 모델"))}</span><select class="sselect" data-setting="default_model">${opts(defaultModelID())}</select></label>
        <label class="srow field"><span class="sl">${esc(t("맥락 요약 모델"))}</span><select class="sselect" data-setting="summary_model">${opts(summaryModelID())}</select></label>
      </div>
      <p class="sfoot">${esc(t("요약은 맥락을 보내는 대화가 한 턴 끝날 때마다 갱신돼요. 싸고 빠른 모델이 좋아요."))}</p>
    </section>
    <section class="sgroup prof-split">
      <div class="prof-side">
        <div class="prof-list" role="listbox" aria-label="${esc(t("모델"))}">${list}</div>
        <div class="prof-tools">
          <button type="button" class="btn icon-btn" data-act="prof-add" title="${esc(t("프로필 추가"))}" aria-label="${esc(t("프로필 추가"))}">${icon("plus")}</button>
          <button type="button" class="btn icon-btn" data-act="prof-del" title="${esc(t("프로필 삭제"))}" aria-label="${esc(t("프로필 삭제"))}"${!P.sel || BUILTIN.has(P.sel) ? " disabled" : ""}>${icon("minus")}</button>
          <span class="grow"></span>${orc}
        </div>
      </div>
      <div class="prof-edit">${P.draft ? editorHTML(P.draft) : `<p class="prof-empty">${esc(t("왼쪽에서 프로필을 고르세요"))}</p>`}</div>
    </section>`;
}

const PLACEHOLDER = { subscription: "sonnet", openrouter: "openai/gpt-6.1-sol", anthropic: "claude-sonnet-5-5", custom: "glm-5.3" };
const PROVIDER_LABEL = p => ({ subscription: t("Claude 구독"), openrouter: "OpenRouter", anthropic: "Anthropic API",
                               custom: t("사용자 지정 (Anthropic 호환)") })[p] ?? p;
const HELP = p => ({
  subscription: t("Claude Code 로그인(구독)으로 실행해요. 키가 필요 없어요."),
  openrouter: t("OpenRouter 의 Anthropic 호환 주소로 Claude Code 를 실행해요 (orc 와 같은 방식). 모델 ID 는 openrouter.ai/models 의 이름 그대로 써요."),
  anthropic: t("Anthropic API 키로 실행해요 (구독 대신 사용량 과금). 처음 열 때 Claude Code 가 키 사용을 한 번 확인할 수 있어요."),
  custom: t("Anthropic Messages API 를 흉내 내는 주소 (LiteLLM 프록시, 각 회사의 Anthropic 호환 엔드포인트 등)."),
})[p] ?? "";

function editorHTML(d) {
  const locked = lockedDraft(), dis = locked ? " disabled" : "";
  const field = (key, label, value, placeholder, extra = "") =>
    `<label class="srow field"><span class="sl">${esc(label)}</span><input class="sinput${key === "name" ? "" : " mono"}" data-draft="${key}" data-keep="draft-${key}"
      value="${esc(value ?? "")}" placeholder="${esc(placeholder)}" spellcheck="false" autocomplete="off"${dis} ${extra}></label>`;
  let h = `<div class="scard">
    ${field("name", t("이름"), d.name, "")}
    <label class="srow field"><span class="sl">${esc(t("방식"))}</span><select class="sselect" data-draft="provider"${BUILTIN.has(d.id) || locked ? " disabled" : ""}>
      ${PROVIDERS.map(p => `<option value="${p}"${p === d.provider ? " selected" : ""}>${esc(PROVIDER_LABEL(p))}</option>`).join("")}</select></label>
    ${field("model", d.provider === "subscription" ? t("모델 (opus·sonnet·haiku, 비우면 기본)") : t("모델 ID"), d.model, PLACEHOLDER[d.provider] ?? "")}`;
  if (d.provider !== "subscription") {
    h += field("smallModel", t("작은 모델 (선택)"), d.smallModel,
      d.provider === "openrouter" ? t("비우면 공통 설정 (OpenRouter)") : t("비우면 위 모델"),
      `title="${esc(t("Claude Code 의 haiku·서브에이전트 자리에 쓰는 모델"))}"`);
  }
  if (d.provider === "custom") h += field("baseURL", t("엔드포인트 URL"), d.baseURL, t("비우면 API 키 탭의 URL"));
  const ok = P.test?.startsWith("OK");
  h += `</div>
    <p class="sfoot">${esc(HELP(d.provider))}</p>
    <div class="sacts">
      ${btn("prof-save", t("저장"), { primary: true, disabled: locked })}
      ${btn("prof-test", P.testing ? t("시험 중…") : t("연결 시험"), { disabled: P.testing || d.provider === "subscription" || !ready(d) })}
      ${P.test ? `<span class="ptest ${ok ? "ok" : "bad"}" role="status">${esc(P.test)}</span>` : ""}
    </div>`;
  return h;
}

function keyRow(name, label) {
  const saved = keySaved(name);
  return `<div class="srow keyrow">
    <input type="password" class="sinput" data-key="${name}" data-keep="key-${name}" placeholder="${esc(saved ? t("저장됨 — 바꾸려면 새 키 입력") : t("API 키"))}"
      aria-label="${esc(label + " · " + t("API 키"))}" autocomplete="off" spellcheck="false">
    ${btn("key-save", t("저장"), { disabled: true, attrs: `data-key="${name}"` })}
    ${saved ? `<span class="c-ok" role="img" aria-label="${esc(t("저장됨"))}">${icon("checkCircle")}</span>${btn("key-clear", t("지우기"), { danger: true, attrs: `data-key="${name}"` })}` : ""}
  </div>`;
}

const textField = (key, label, placeholder = "", title = "") =>
  `<label class="srow field"><span class="sl">${esc(label)}</span><input class="sinput mono" data-save="${key}" data-keep="set-${key}"
    value="${esc(S.settings[key] ?? "")}" placeholder="${esc(placeholder)}" spellcheck="false" autocomplete="off"${title ? ` title="${esc(title)}"` : ""}></label>`;

function keysHTML() {
  const dir = (P.info?.keys_file ?? "").replace(/[\\/]keys\.json$/, "");
  const orcKey = P.info?.orc_key ? `<div class="sacts">${btn("orc", t("~/.config/openrouter/key 에서 가져오기"), { attrs: `data-key="1" title="${esc(t("orc 가 쓰는 키 파일을 복사해요 (별칭 프로필도 함께 가져와요)"))}"` })}</div>` : "";
  return `
    <section class="sgroup" aria-labelledby="k-or"><h3 id="k-or">OpenRouter</h3>
      <div class="scard">${keyRow("openrouter", "OpenRouter")}${orcKey}
        ${textField("or_small", t("작은 모델 (haiku 자리)"))}
        ${textField("or_vision", t("이미지 대체 모델"), "", t("텍스트 전용 모델에 이미지가 들어오면 이 모델로 넘겨요 (비우면 끔)"))}</div>
    </section>
    <section class="sgroup" aria-labelledby="k-an"><h3 id="k-an">Anthropic API</h3>
      <div class="scard">${keyRow("anthropic", "Anthropic API")}</div>
    </section>
    <section class="sgroup" aria-labelledby="k-cu"><h3 id="k-cu">${esc(t("사용자 지정 (Anthropic 호환)"))}</h3>
      <div class="scard">${textField("custom_base_url", t("엔드포인트 URL"), "http://127.0.0.1:4000")}${keyRow("custom", t("사용자 지정 (Anthropic 호환)"))}</div>
      <p class="sfoot">${esc(t("키는 %@/keys.json 에 본인만 읽을 수 있게(0600) 저장돼요. 앱 터미널에서 그 모델로 대화를 열 때 환경변수로 넘겨요.", shortPath(dir) || "—"))}</p>
    </section>`;
}

/** the terminal's font stack: D2Coding (bundled, loaded by terms.js) or the platform's monospace */
export function termFamily(face = termFace()) {
  const sys = isMac ? 'ui-monospace, "SF Mono", Menlo' : '"Cascadia Mono", Consolas, "DejaVu Sans Mono", "Liberation Mono"';
  return (face === "d2coding" ? '"D2Coding", ' : "") + sys + ', "D2Coding", "Noto Sans Mono CJK KR", monospace';
}

function terminalHTML() {
  const face = termFace(), size = termSize();
  const radio = (v, label) => `<label class="scheck"><input type="radio" name="term_face" value="${v}" data-setting="term_face"${face === v ? " checked" : ""}> ${esc(label)}</label>`;
  let foot = t("열린 터미널에도 바로 적용돼요. ⌘+ / ⌘− 로도 글자 크기를 바꿀 수 있어요. D2Coding © NAVER Corp., SIL Open Font License 1.1.");
  if (!isMac) foot = foot.replace("⌘+", "Ctrl+=").replace("⌘−", "Ctrl+−");
  return `
    <section class="sgroup" aria-labelledby="t-font"><h3 id="t-font">${esc(t("글꼴"))}</h3>
      <div class="scard">
        <div role="radiogroup" aria-labelledby="t-font">
          ${radio("d2coding", t("D2Coding — 한글과 영문 폭이 정확히 2:1"))}
          ${radio("system", isMac ? t("SF Mono — macOS 기본 (한글 사이가 조금 벌어져요)") : t("시스템 고정폭 글꼴 (한글 사이가 조금 벌어져요)"))}
        </div>
        <div class="srow"><span class="sl" id="t-size">${esc(t("글자 크기"))}</span><span class="sv stepper" role="group" aria-labelledby="t-size">
          <button type="button" class="btn icon-btn" data-act="size" data-d="-1" aria-label="${esc(t("글자 작게"))}"${size <= 9 ? " disabled" : ""}>${icon("minus")}</button>
          <output class="num" aria-live="polite">${esc(`${Math.trunc(size)} pt`)}</output>
          <button type="button" class="btn icon-btn" data-act="size" data-d="1" aria-label="${esc(t("글자 크게"))}"${size >= 28 ? " disabled" : ""}>${icon("plus")}</button></span></div>
        <div class="tpreview" translate="no" style="font-family:${esc(termFamily(face))};font-size:${size}px">열려 있는 터미널에서 연달아 | abc 123<br>⏺ 고쳐서 설치했어요. Claude 의 답</div>
      </div>
      <p class="sfoot">${esc(foot)}</p>
    </section>
    <section class="sgroup">
      <div class="scard"><label class="scheck"><input type="checkbox" data-setting="skip_permissions"${S.settings.skip_permissions === "1" ? " checked" : ""}> ${esc(t("Claude 를 권한 확인 없이 실행 (--dangerously-skip-permissions)"))}</label></div>
      <p class="sfoot">${esc(t("켜면 앱 터미널의 Claude 가 파일 수정·명령 실행을 묻지 않고 바로 해요. 믿을 수 있는 폴더에서만 켜세요. 새로 여는 대화부터 적용돼요."))}</p>
    </section>
    <section class="sgroup">
      <div class="scard"><label class="srow field"><span class="sl">${esc(t("안 쓰는 대화 잠재우기"))}</span>
        <select class="sselect" data-setting="sleep_idle_hours">${sleepOptions()}</select></label></div>
      <p class="sfoot">${esc(t("열어 둔 대화마다 Claude 가 메모리를 100MB 남짓 써요. 켜면 마지막 메시지 뒤로 이 시간 동안 안 쓴 대화의 Claude 를 끝내 두고, 탭을 고르면 같은 대화를 이어서 열어요. 탭과 그래프는 그대로예요. 패널에 보이는 탭, 작업 중이거나 명령이 돌고 있는 대화, 예약(/loop 등)을 건 대화, '잠재우지 않기'로 고정한 탭은 건드리지 않아요."))}</p>
    </section>`;
}

/** Off, or after 1 / 3 / 6 / 12 / 24 hours (the Mac app's choices; it stores whole hours, unset = off) */
function sleepOptions() {
  const h = parseFloat(S.settings.sleep_idle_hours), cur = Number.isFinite(h) && h > 0 ? h : 0;
  const hours = [0, 1, 3, 6, 12, 24];
  if (!hours.includes(cur)) hours.push(cur);   // a value set elsewhere stays visible
  return hours.map(v => `<option value="${v}"${v === cur ? " selected" : ""}>${esc(v ? t("%lld시간 쉬면", v) : t("끔"))}</option>`).join("");
}

function placesHTML() {
  const rows = S.places.map(p => {
    const used = placeUsage(p.id), base = p.path.split(/[\\/]/).filter(Boolean).pop() ?? p.path;
    return `<div class="place-row">
      <span class="${p.exists ? "muted" : "bad"}">${icon(p.exists ? "folder" : "folderMissing")}</span>
      <div class="place-main">
        <input class="sinput plain" data-place="${p.id}" data-keep="place-${p.id}" value="${esc(p.name)}" placeholder="${esc(base)}" aria-label="${esc(t("이름"))}" spellcheck="false" autocomplete="off">
        <div class="place-path" translate="no">${esc(shortPath(p.path))}${p.exists ? "" : `<span class="bad">${esc(t(" — 폴더가 없어요"))}</span>`}</div>
      </div>
      <span class="place-used num">${esc(used === 0 ? t("쓰는 대화 없음") : t("대화 %lld개", used))}</span>
      <button type="button" class="ghost-btn" data-act="place-reveal" data-path="${esc(p.path)}" title="${esc(isMac ? t("Finder 에서 보기") : t("폴더 열기"))}" aria-label="${esc(isMac ? t("Finder 에서 보기") : t("폴더 열기"))}"${p.exists ? "" : " disabled"}>${icon("arrowUpRight")}</button>
      <button type="button" class="ghost-btn danger" data-act="place-remove" data-id="${p.id}" title="${esc(t("목록에서 빼기"))}" aria-label="${esc(t("목록에서 빼기"))}">${icon("trash")}</button>
    </div>`;
  }).join("");
  return `
    <p class="sintro">${esc(t("대화마다 파일을 모아 둘 작업 폴더를 고를 때 쓰는 목록이에요. 각 대화의 작업 폴더는 그래프에서 노드를 선택해 인스펙터의 '작업 폴더' 에서 정해요."))}</p>
    <div class="scard places">${rows || `<p class="prof-empty">${esc(t("아직 폴더가 없어요"))}</p>`}</div>
    <div class="sacts">${btn("place-add", t("폴더 추가…"))}<span class="grow"></span><span class="sfoot">${esc(t("고른 대화는 파일을 그 폴더 안에 만들고 고쳐요"))}</span></div>`;
}

/** CTXGRAPH_TEST_DUMP and tools/settings_parity.py: the settings as this app reads them */
export function prefsView() {
  return {
    default_model: defaultModelID(), summary_model: summaryModelID(),
    skip_permissions: S.settings.skip_permissions === "1", experimental: S.settings.experimental === "1",
    sleep_hours: (h => (Number.isFinite(h) && h > 0 ? h : 0))(parseFloat(S.settings.sleep_idle_hours)),
    show_agents: S.settings.show_agents !== "0", agents_webfetch: S.settings.agents_webfetch === "1",
    term_face: termFace(), term_size: termSize(),
    or_small: S.settings.or_small ?? "", or_vision: S.settings.or_vision ?? "", custom_base_url: S.settings.custom_base_url ?? "",
    models: models().map(m => [m.id, m.name, m.provider, m.model ?? null, m.small_model ?? null, m.base_url ?? null, m.sort, !!m.ready]),
    keys: Object.fromEntries(KEYS.map(k => [k, keySaved(k)])),
    places: S.places.map(p => [placeTitle(p), p.path, !!p.exists, placeUsage(p.id)]),
    scope: Object.fromEntries(S.allNodes.filter(n => n.writeLimited || n.writeStrict).map(n => [n.id, sandboxKey(n.id)])),
    open: settingsOpen() ? P.tab : null,
  };
}

/** test steps: read prefs_info again (key status) */
export const reloadPrefsInfo = () => loadInfo();
