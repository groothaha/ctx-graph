// Updates (step 5c). A copy installed with an installer (setup .exe, .deb, AppImage) looks for a newer version
// when it starts and once a day, unless settings.update_check is "0"; a notice then offers "Update and restart".
// The settings window's Updates tab has the switch, "Check now" and the version. The download is checked against
// the project's signing key before it is installed (update.rs). On macOS the download is the Swift app, so this
// app never updates itself there.

import { t } from "./i18n.js";
import { esc } from "./fmt.js";
import { S } from "./store.js";

const DAY = 24 * 3600 * 1000;
let invoke = null, info = {}, on = {};

/** found: {version, current, notes} | null · failed: why the last install didn't work */
export const upd = { found: null, checking: false, checkedAt: 0, busy: false, progress: null, failed: null, later: false };

export function mountUpdates(invokeFn, appInfo, handlers) {
  invoke = invokeFn;
  info = appInfo;
  on = handlers;
  window.__TAURI__?.event?.listen("update-progress", e => { upd.progress = e.payload; on.changed?.(); });
  if (!info.can_update) return;
  const auto = () => { if (S.settings.update_check !== "0") check(false); };
  setTimeout(auto, 8000);   // after the first snapshot (settings) is in
  setInterval(auto, DAY);
}

/** manual: "Check now" — says when there is nothing new, and why a check failed (an automatic one stays quiet) */
export async function check(manual) {
  if (!invoke || !info.can_update || upd.checking || upd.busy) return;
  upd.checking = true;
  on.changed?.();
  try {
    upd.found = await invoke("update_check");
    upd.checkedAt = Date.now();
    upd.failed = null;
    if (upd.found) upd.later = false;
    else if (manual) on.notice?.(t("최신 버전이에요 (%@)", info.version));
  } catch (e) {
    if (manual) on.notice?.(t("업데이트를 확인하지 못했어요: %@", String(e)));
  } finally {
    upd.checking = false;
    on.changed?.();
  }
}

async function install() {
  if (!upd.found || upd.busy) return;
  Object.assign(upd, { busy: true, progress: null, failed: null });
  on.changed?.();
  try {
    await invoke("update_install");   // when it works the app restarts (Windows: the installer starts the new one)
  } catch (e) {
    // the update found is used up: look again before trying once more
    Object.assign(upd, { busy: false, found: null, failed: String(e) });
    on.changed?.();
  }
}

export function updateAct(a) {
  if (a === "update-install") install();
  else if (a === "update-later") { upd.later = true; on.changed?.(); }
  else if (a === "update-check") check(true);
  else if (a === "update-dismiss") { upd.failed = null; on.changed?.(); }
  else return false;
  return true;
}

function percent() {
  const p = upd.progress;
  return p?.total ? Math.min(100, Math.floor(p.done * 100 / p.total)) : null;
}

const downloading = () => percent() == null ? t("업데이트를 내려받는 중…") : t("업데이트를 내려받는 중… %lld%%", percent());

/** notices over the graph: downloading, a failed install, or a new version */
export function updateNotices() {
  if (upd.busy) return [{ text: downloading(), info: true }];
  if (upd.failed) {
    return [{ text: t("업데이트를 설치하지 못했어요: %@", upd.failed),
              acts: [{ act: "update-check", label: t("다시 확인") }, { act: "update-dismiss", label: t("닫기") }] }];
  }
  if (upd.found && !upd.later) {
    return [{ text: t("CtxGraph %@ 이 나왔어요", upd.found.version), info: true,
              acts: [{ act: "update-install", label: t("업데이트하고 다시 시작"), primary: true }, { act: "update-later", label: t("나중에") }] }];
  }
  return [];
}

const clock = ms => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** the settings window's Updates tab; row and button come from setup.js, so both tabs draw alike */
export function updatesHTML(row, button) {
  const can = !!info.can_update;
  const state = upd.busy ? esc(downloading())
    : upd.found ? esc(t("%@ 이 나왔어요", upd.found.version))
      : upd.checking ? esc(t("확인하는 중…"))
        : upd.checkedAt ? esc(t("최신 버전이에요")) + ` <span class="muted">· ${esc(t("%@ 에 확인", clock(upd.checkedAt)))}</span>`
          : `<span class="muted">${esc(t("아직 확인하지 않았어요"))}</span>`;
  const foot = can
    ? t("앱을 켤 때와 하루에 한 번 GitHub 의 최신 릴리스를 확인해요. 받은 파일은 프로젝트 서명 키로 확인한 뒤에만 설치하고, 설치하면 앱이 다시 시작해요. 터미널 탭의 대화는 끊기지 않고 이어져요.")
    : navigator.platform.startsWith("Mac")
      ? t("Mac 에서는 Mac 앱(Releases·Homebrew)으로 업데이트해요.")
      : t("설치 파일로 설치한 앱이 아니라서 스스로 업데이트하지 않아요.");
  return `
      <section class="sgroup" aria-labelledby="s-updates">
        <h3 id="s-updates">${esc(t("업데이트"))}</h3>
        <div class="scard"${upd.checking || upd.busy ? ' aria-busy="true"' : ""}>
          ${row(t("버전"), esc(info.version ?? "—"), "num")}
          ${can ? row(t("상태"), state) : ""}
          ${can ? `<label class="scheck"><input type="checkbox" data-setting="update_check"${S.settings.update_check !== "0" ? " checked" : ""}> ${esc(t("새 버전을 알아서 확인하기"))}</label>` : ""}
          ${can ? `<div class="sacts">
            ${upd.found ? button("update-install", t("업데이트하고 다시 시작"), { primary: true, disabled: upd.busy }) : ""}
            <span class="grow"></span>
            ${button("update-check", t("지금 확인"), { disabled: upd.checking || upd.busy })}
          </div>` : ""}
        </div>
        <p class="sfoot">${esc(foot)}</p>
      </section>`;
}

/** CTXGRAPH_TEST_DUMP */
export const updateDump = () => ({ version: info.version, can_update: !!info.can_update,
                                   found: upd.found?.version ?? null, busy: upd.busy, failed: upd.failed });
