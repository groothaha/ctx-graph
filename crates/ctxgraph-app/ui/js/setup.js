// First-run setup and Settings → Claude Code (step 4a). Mac app: Onboarding.swift — the start guide on an
// empty graph (Onboarding), the warning over the canvas when hooks are off (HookBanner), and the settings tab
// (HookSettings). Rust: setup.rs (hooks run the `ctxgraph` CLI next to the app).
import { t } from "./i18n.js";
import { esc, shortPath, num } from "./fmt.js";
import { icon } from "./icons.js";
import { S } from "./store.js";

let invoke = null, on = {}, dialog = null, lastCheck = 0;
/** status: setup_status (null until the first answer), error: the backend couldn't run */
export const setup = { status: null, error: null, busy: false, usage: null };

export function mountSetup(invokeFn, handlers) {
  invoke = invokeFn;
  on = handlers;
  dialog = document.createElement("dialog");
  dialog.id = "settings";
  dialog.setAttribute("aria-labelledby", "settings-title");
  document.body.append(dialog);
  dialog.addEventListener("click", e => {
    if (e.target === dialog) return dialog.close();   // the backdrop
    act(e.target.closest("[data-act]"));
  });
  dialog.addEventListener("change", e => {
    const k = e.target.dataset.setting;
    if (k) setSetting(k, e.target.checked ? "1" : "0");
  });
  // the Mac app checks again whenever it comes back to the front
  addEventListener("focus", () => { if (Date.now() - lastCheck > 30_000) refreshSetup(); });
  refreshSetup();
}

export async function refreshSetup() {
  lastCheck = Date.now();
  try {
    setup.status = await invoke("setup_status");
    setup.error = null;
  } catch (e) {
    setup.error = t("백엔드를 실행하지 못했어요: %@", String(e));
  }
  changed();
}

async function setHooks(turnOn) {
  setup.busy = true;
  changed();
  try {
    on.notice?.(await invoke("hooks_set", { on: turnOn }));
  } catch (e) {
    on.notice?.(String(e));
  }
  await refreshSetup();
  setup.busy = false;
  changed();
}

async function setSetting(key, value) {
  S.settings[key] = value;   // right away; the next snapshot agrees
  changed();
  try { await invoke("set_setting", { key, value }); } catch (e) { on.notice?.(String(e)); }
}

function changed() {
  on.changed?.();
  if (dialog?.open) renderDialog();
}

/** clicks from the start guide, the canvas warning and the settings tab */
export function act(b) {
  const a = b?.dataset.act;
  if (a === "hooks-on") setHooks(true);
  else if (a === "hooks-off") setHooks(false);
  else if (a === "recheck") refreshSetup();
  else if (a === "settings-close") dialog.close();
  else return false;
  return true;
}

const hs = () => setup.status;
const claudeOK = () => !setup.error && !!hs()?.claude && !!hs()?.cli;
export const hooksOK = () => !!hs()?.ok;

const button = (act, label, { disabled = false, primary = false } = {}) =>
  `<button type="button" class="btn${primary ? " primary" : ""}" data-act="${act}"${disabled ? " disabled" : ""}>${esc(label)}</button>`;

// ── the start guide (empty graph) ──

function step(n, { done = false, failed = false, last = false, title, detail, actions = "" }) {
  const mark = done ? icon("check") : failed ? "!" : String(n);
  // the list numbers the steps for screen readers; the mark is drawing only, "done" is said in words
  return `<li class="ob-step${done ? " done" : ""}${failed ? " failed" : ""}${last ? " last" : ""}">
    <div class="ob-rail" aria-hidden="true"><span class="ob-mark">${mark}</span>${last ? "" : `<span class="ob-line"></span>`}</div>
    <div class="ob-body"><div class="ob-head"><b>${esc(title)}${done ? `<span class="sr"> · ${esc(t("완료"))}</span>` : ""}</b>${actions}</div><p>${esc(detail)}</p></div>
  </li>`;
}

export function onboardingHTML() {
  const st = hs(), busy = setup.busy;
  let first;
  if (setup.error) {
    first = step(1, { failed: true, title: "Claude Code", detail: setup.error, actions: button("recheck", t("다시 확인")) });
  } else if (st && !st.cli) {
    const exe = navigator.userAgent.includes("Windows") ? "ctxgraph.exe" : "ctxgraph";
    first = step(1, { failed: true, title: "CtxGraph CLI", detail: t("%@ 명령을 찾지 못했어요 — 앱과 같은 폴더에 있어야 해요", exe),
                      actions: button("recheck", t("다시 확인")) });
  } else {
    first = step(1, {
      done: claudeOK(), failed: !!st && !claudeOK(), title: "Claude Code",
      detail: !st ? t("확인하는 중…") : st.claude ? t("찾았어요 · ") + shortPath(st.claude)
        : t("claude 명령을 찾지 못했어요 — Claude Code 를 먼저 설치해 주세요"),
      actions: st && !claudeOK() ? button("recheck", t("다시 확인")) : "",
    });
  }
  const ok = hooksOK();
  const second = step(2, {
    done: ok, title: t("맥락 연결 켜기"),
    detail: ok ? t("켜져 있어요") : t("~/.claude/settings.json 에 훅을 넣어요. 원래 파일은 옆에 백업해요."),
    actions: !ok && claudeOK() ? button("hooks-on", st?.stale ? t("경로 고치기") : t("켜기"), { disabled: busy || !!st?.error, primary: true }) : "",
  });
  // this app can't edit the graph yet (that comes next): /ctx inside Claude Code adds and links
  const third = step(3, { last: true, title: t("대화 두 개를 그래프에 넣고 잇기"),
    detail: t("Claude Code 에서 /ctx 를 입력하면 지금 대화가 그래프에 들어가요. 다른 대화와 이어 달라고 하면 화살표가 생겨요. 카드를 더블클릭하면 오른쪽 터미널에서 이어서 써요.") });
  return `<section class="onboarding" aria-labelledby="ob-title">
    <h2 id="ob-title">${esc(t("대화를 이으면 맥락이 흘러요"))}</h2>
    <p class="ob-sub">${esc(t("A → B 로 이으면, B 에서 메시지를 보낼 때마다 A 의 최신 요약이 같이 들어가요."))}</p>
    <ol class="ob-steps">${first}${second}${third}</ol>
    ${st?.error ? `<p class="ob-err">${esc(st.error)}</p>` : ""}
  </section>`;
}

// ── the warning over the canvas (only when there are cards: arrows without hooks carry nothing) ──

export function hookNotices() {
  if (!S.nodes.length) return [];
  if (setup.error) return [{ text: setup.error, act: "recheck", label: t("다시 확인") }];
  const st = hs();
  if (!st || st.ok) return [];
  if (!st.cli) return [{ text: t("%@ 명령을 찾지 못했어요 — 앱과 같은 폴더에 있어야 해요", "ctxgraph"), act: "recheck", label: t("다시 확인") }];
  const text = st.stale ? t("훅이 예전 위치의 스크립트를 가리켜요 — 맥락이 안 갈 수 있어요")
    : st.partial ? t("훅 일부가 빠져 있어요 — 맥락이 제대로 안 갈 수 있어요")
      : t("맥락 연결(훅)이 꺼져 있어요 — 화살표가 있어도 맥락이 안 가요");
  return [{ text, act: "hooks-on", label: st.stale || st.partial ? t("고치기") : t("켜기"), disabled: setup.busy || !!st.error }];
}

// ── Settings → Claude Code ──

export async function openSettings() {
  renderDialog();
  dialog.showModal();
  dialog.querySelector("[data-act]")?.focus();
  refreshSetup();
  try { setup.usage = await invoke("usage"); } catch { setup.usage = null; }
  if (dialog.open) renderDialog();
}

// paths and program names are never machine-translated
const row = (label, value, cls = "") =>
  `<div class="srow"><span class="sl">${esc(label)}</span><span class="sv ${cls}"${cls === "path" ? ' translate="no"' : ""}>${value}</span></div>`;

function skillText(s) {
  return s === "managed" ? t("들어 있어요") : s === "custom" ? t("직접 만든 /ctx 스킬이 있어 그대로 둬요")
    : s === "none" ? t("켜면 같이 넣어요") : "—";
}

function renderDialog() {
  const st = hs(), u = setup.usage, busy = setup.busy;
  const state = setup.error ? `<span class="bad">${esc(t("확인할 수 없어요"))}</span>`
    : !st ? esc(t("확인하는 중…"))
      : st.ok ? esc(t("켜져 있어요")) + (st.owner === "mac" ? ` <span class="muted">· ${esc(t("Mac 앱이 넣은 훅"))}</span>` : "")
        : `<span class="bad">${esc(st.stale ? t("예전 경로를 가리켜요") : st.partial ? t("일부만 들어 있어요") : t("꺼져 있어요"))}</span>`;
  const claude = !st ? "—" : st.claude ? esc(shortPath(st.claude) + (st.claude_version ? ` · ${st.claude_version}` : ""))
    : `<span class="bad">${esc(t("찾지 못함"))}</span>`;
  const mac = st?.owner === "mac" && st.ok;
  // what the installed hooks run: the Mac app's script when they're its hooks, else the CLI next to this app
  const cli = !st ? "—" : mac && st.mac_script ? esc(shortPath(st.mac_script))
    : st.cli ? esc(shortPath(st.cli)) : `<span class="bad">${esc(t("찾지 못함"))}</span>`;
  const blocked = busy || !st || !!st?.error || !!setup.error;
  const model = S.snap?.models?.find(m => m.id === (u?.summary_model ?? S.settings.summary_model));
  const usage = !u ? `<p class="muted">—</p>`
    : row(t("오늘"), esc(t("%lld회", num(u.today))), "num")
      + row(t("최근 7일"), esc(t("%lld회", num(u.week)) + (u.failed_week > 0 ? t(" (실패 %lld)", u.failed_week) : "")), "num")
      + row(t("최근 30일"), esc(t("%lld회", num(u.month))), "num")
      + row(t("요약 모델"), esc(model?.name ?? u.summary_model ?? "—"), "muted");
  const agents = S.settings.show_agents !== "0", webfetch = S.settings.agents_webfetch === "1";
  dialog.innerHTML = `
    <header class="shead">
      <h2 id="settings-title">${esc(t("설정"))}</h2>
      <nav class="stabs" aria-label="${esc(t("설정"))}"><span class="stab on" aria-current="page">${icon("graph")}Claude Code</span></nav>
      <button type="button" class="close" data-act="settings-close" aria-label="${esc(t("닫기"))}">${icon("close")}</button>
    </header>
    <div class="sbody">
      <section class="sgroup" aria-labelledby="s-hooks">
        <h3 id="s-hooks">${esc(t("맥락 연결 (Claude Code 훅)"))}</h3>
        <div class="scard"${busy ? ' aria-busy="true"' : ""}>
          ${setup.error ? `<p class="bad">${esc(setup.error)}</p>` : ""}
          ${row(t("상태"), state)}
          ${row("Claude Code", claude, "path")}
          ${row(t("훅이 실행하는 명령"), cli, "path")}
          ${row(t("설정 파일"), esc(shortPath(st?.settings ?? "")) || "—", "path")}
          ${row(t("/ctx 명령"), esc(skillText(st?.skill)), "muted")}
          ${st?.error ? `<p class="bad">${esc(st.error)}</p>` : ""}
          ${mac ? `<p class="muted">${esc(t("Mac 앱이 넣은 훅이 들어 있어요. 이 앱도 같은 데이터로 그대로 써서 바꾸지 않아요."))}</p>` : ""}
          <div class="sacts">
            ${mac ? "" : button("hooks-on", st?.ok ? t("다시 넣기") : t("켜기"), { disabled: blocked || !st?.cli, primary: !st?.ok })}
            ${button("hooks-off", t("끄기 (훅 빼기)"), { disabled: blocked || !(st?.installed || st?.partial) })}
            <span class="grow"></span>
            ${button("recheck", t("다시 확인"), { disabled: busy })}
          </div>
        </div>
        <p class="sfoot">${esc(t("켜면 UserPromptSubmit·Stop·SessionStart·Notification·PreToolUse 훅을 settings.json 에 넣고, 원래 파일은 옆에 백업해요. 끄면 CtxGraph 훅만 빼고 다른 훅·설정은 그대로 둬요. 그래프와 요약은 지워지지 않아요."))}</p>
      </section>
      <section class="sgroup" aria-labelledby="s-usage">
        <h3 id="s-usage">${esc(t("요약 사용량"))}</h3>
        <div class="scard">${usage}</div>
        <p class="sfoot">${esc(t("요약은 맥락을 보내는(나가는 화살표가 있는) 대화만, 턴이 끝나고 20초 잠잠해지고 이전 요약에서 2분이 지나면 새로 붙은 부분만 반영해 만들어요. 구독 모델이면 Claude Code 사용량에서 나가요."))}</p>
      </section>
      <section class="sgroup" aria-labelledby="s-agents">
        <h3 id="s-agents">${esc(t("에이전트"))}</h3>
        <div class="scard">
          <label class="scheck"><input type="checkbox" data-setting="show_agents"${agents ? " checked" : ""}> ${esc(t("대화가 부른 에이전트 보이기"))}</label>
          <label class="scheck${agents ? "" : " off"}"><input type="checkbox" data-setting="agents_webfetch"${webfetch ? " checked" : ""}${agents ? "" : " disabled"}> ${esc(t("web-fetch 에이전트도 목록에 넣기"))}</label>
        </div>
        <p class="sfoot">${esc(t("대화 카드 밑에 그 대화가 부른 서브에이전트 수를 배지로 보여요. 배지를 누르면 펼쳐지고, 실행 중인 에이전트는 접혀 있어도 보여요. 에이전트를 누르면 받은 지시와 보고를 볼 수 있어요. 페이지 하나를 읽고 끝나는 web-fetch 에이전트는 기본으로 개수만 보여요."))}</p>
      </section>
    </div>`;
}

/** CTXGRAPH_TEST_DUMP: what setup knows */
export const setupDump = () => ({ status: setup.status, error: setup.error, settingsOpen: !!dialog?.open });
