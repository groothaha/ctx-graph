"""sleep-candidates: 앱의 '안 쓰는 대화 잠재우기'가 끝내도 되는 대화만 고르는지.

판단 근거는 가짜 `claude agents --json`(상태·pid·시작 시각), 기록 파일의 마지막 메시지 시각,
그 pid 아래 실제로 도는 프로세스(도구 명령), 기록 속 예약 도구 호출.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import time
import unittest

from support import IS_WIN, Sandbox, compact

HOUR = 3600
S1 = "11111111-aaaa-4aaa-8aaa-111111111111"
S2 = "22222222-bbbb-4bbb-8bbb-222222222222"
S3 = "33333333-cccc-4ccc-8ccc-333333333333"


def iso(t: float) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(t))


class SleepTest(unittest.TestCase):
    def setUp(self):
        self.sb = Sandbox("ko")
        self.procs: list[subprocess.Popen] = []
        self.agents: list[dict] = []
        self.now = time.time()

    def tearDown(self):
        for p in self.procs:
            try:
                p.kill() if IS_WIN else os.killpg(p.pid, 9)
            except OSError:
                pass
            p.wait()
        self.sb.close()

    # ── 준비 ──
    def idle_pid(self) -> int:
        """아래에 도구 명령이 없는 진짜 프로세스 (Claude 자리)"""
        p = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"], start_new_session=True)
        self.procs.append(p)
        return p.pid

    def busy_pid(self) -> int:
        """Claude 가 Bash 도구로 띄운 작업처럼: 셸 스냅숏을 source 하는 셸이 아래에 돈다"""
        snap = self.sb.dir / "shell-snapshots" / "snapshot-zsh-1.sh"
        snap.parent.mkdir(exist_ok=True)
        snap.write_text("sleep 60\n")
        p = subprocess.Popen(["/bin/sh", "-c", f"/bin/sh {snap}; :"], start_new_session=True)
        self.procs.append(p)
        deadline = time.time() + 5
        while time.time() < deadline:
            out = subprocess.run(["/bin/ps", "-axo", "ppid=,command="], capture_output=True, text=True).stdout
            if any(line.split(None, 1)[0] == str(p.pid) and "snapshot-zsh-1" in line for line in out.splitlines()):
                return p.pid
            time.sleep(0.05)
        self.fail("tool shell did not start")

    def live(self, sid: str, status: str = "idle", pid: int | None = None, started: float | None = None):
        self.agents.append({"sessionId": sid, "pid": pid if pid is not None else self.idle_pid(),
                            "status": status, "kind": "interactive", "cwd": "/tmp/x",
                            "startedAt": int((started if started is not None else self.now - 30 * 24 * HOUR) * 1000)})
        (self.sb.fake / "agents.json").write_text(json.dumps(self.agents))

    def talk(self, sid: str, last: float, extra: list[str] = (), touch: float | None = None) -> None:
        """last 시각에 끝난 대화 + 그 뒤에 붙는 줄(extra). touch 면 파일 수정 시각을 그때로."""
        proj = self.sb.projects / re.sub(r"[^A-Za-z0-9]", "-", "/tmp/x")
        proj.mkdir(parents=True, exist_ok=True)
        p = proj / f"{sid}.jsonl"
        lines = [
            compact({"type": "user", "message": {"role": "user", "content": "hi"}, "timestamp": iso(last - 60),
                     "sessionId": sid}),
            compact({"type": "assistant", "message": {"role": "assistant", "content": [{"type": "text", "text": "ok"}]},
                     "timestamp": iso(last), "sessionId": sid}),
            *extra,
        ]
        p.write_text("\n".join(lines) + "\n")
        if touch is not None:
            os.utime(p, (touch, touch))

    def schedule_line(self, sid: str, at: float, tool: str = "ScheduleWakeup") -> str:
        return compact({"type": "assistant", "timestamp": iso(at), "sessionId": sid, "message": {
            "role": "assistant", "content": [{"type": "tool_use", "id": "t1", "name": tool,
                                              "input": {"delaySeconds": 1200}}]}})

    def candidates(self, *sids: str, hours: float = 6) -> dict:
        r = self.sb.run("sleep-candidates", "--hours", str(hours), *sids)
        return json.loads(r.stdout)

    # ── 시험 ──
    def test_long_idle_sleeps_and_recent_does_not(self):
        self.talk(S1, self.now - 10 * HOUR)
        self.talk(S2, self.now - 1 * HOUR)
        self.live(S1)
        self.live(S2)
        out = self.candidates(S1, S2)
        self.assertEqual(out["sleep"], [S1])
        self.assertEqual(out["skip"], {S2: "recent"})

    def test_metadata_after_last_message_does_not_count_as_activity(self):
        # Claude Code 는 쉬는 동안에도 시각 없는 메타데이터 줄을 덧붙여 파일 수정 시각이 늘 최근이다
        meta = [compact({"type": "api-request-route", "sessionId": S1}),
                compact({"type": "data-flow-records", "sessionId": S1})]
        self.talk(S1, self.now - 10 * HOUR, extra=meta, touch=self.now - 60)
        self.live(S1)
        self.assertEqual(self.candidates(S1)["sleep"], [S1])

    def test_last_message_found_beyond_the_tail_window(self):
        # 최근 메시지 뒤에 ~2.6MB 메타데이터: 끝 2MB 에 메시지가 없어도 파일 전체에서 찾아 '최근' 이어야 한다
        # (못 찾으면 한 달 전 시작 시각으로 판단해 재워 버린다)
        meta = [compact({"type": "data-flow-records", "pad": "x" * 1000}) for _ in range(2600)]
        self.talk(S1, self.now - 1 * HOUR, extra=meta)
        self.live(S1)
        self.assertEqual(self.candidates(S1)["skip"], {S1: "recent"})

    def test_recent_resume_counts_as_activity(self):
        self.talk(S1, self.now - 50 * HOUR)
        self.live(S1, started=self.now - 1 * HOUR)
        self.assertEqual(self.candidates(S1)["skip"], {S1: "recent"})

    def test_busy_waiting_and_unknown_sessions_stay(self):
        for sid in (S1, S2):
            self.talk(sid, self.now - 10 * HOUR)
        self.live(S1, status="busy")
        self.live(S2, status="waiting")
        out = self.candidates(S1, S2, S3)
        self.assertEqual(out["sleep"], [])
        self.assertEqual(out["skip"], {S1: "busy", S2: "waiting", S3: "not-live"})

    @unittest.skipIf(IS_WIN, "도구 셸(셸 스냅숏) 확인은 sh 가 있는 맥·리눅스에서")
    def test_running_tool_command_keeps_it_awake(self):
        self.talk(S1, self.now - 10 * HOUR)
        self.talk(S2, self.now - 10 * HOUR)
        self.live(S1, pid=self.busy_pid())
        self.live(S2)
        out = self.candidates(S1, S2)
        self.assertEqual(out["sleep"], [S2])
        self.assertEqual(out["skip"], {S1: "tool-running"})

    def test_recent_schedule_keeps_it_awake(self):
        self.talk(S1, self.now - 10 * HOUR, extra=[self.schedule_line(S1, self.now - 48 * HOUR)])
        self.talk(S2, self.now - 10 * HOUR, extra=[self.schedule_line(S2, self.now - 48 * HOUR, "CronCreate")])
        self.talk(S3, self.now - 10 * HOUR, extra=[self.schedule_line(S3, self.now - 10 * 24 * HOUR)])
        for sid in (S1, S2, S3):
            self.live(sid)
        out = self.candidates(S1, S2, S3)
        self.assertEqual(out["sleep"], [S3])
        self.assertEqual(out["skip"], {S1: "scheduled", S2: "scheduled"})

    def subagent(self, sid: str, aid: str, finished: bool = False, interrupted: bool = False,
                 age: float = 0) -> None:
        """대화 안에서 부른 에이전트 (백그라운드). age = 기록이 마지막으로 바뀐 뒤 지난 시간"""
        d = self.sb.projects / re.sub(r"[^A-Za-z0-9]", "-", "/tmp/x") / sid / "subagents"
        d.mkdir(parents=True, exist_ok=True)
        lines = [compact({"type": "user", "isSidechain": True, "message": {"role": "user", "content": "go"},
                          "timestamp": iso(self.now - age - 60)})]
        if interrupted:
            lines.append(compact({"type": "user", "isSidechain": True, "timestamp": iso(self.now - age),
                                  "message": {"role": "user", "content": [
                                      {"type": "text", "text": "[Request interrupted by user for tool use]"}]}}))
        f = d / f"agent-{aid}.jsonl"
        f.write_text("\n".join(lines) + "\n")
        os.utime(f, (self.now - age, self.now - age))
        meta = {"agentType": "general-purpose", "requestShape": "background"}
        if finished:
            meta["finished"] = True
        (d / f"agent-{aid}.meta.json").write_text(json.dumps(meta))

    def test_running_background_agent_keeps_it_awake(self):
        # 마지막 메시지는 10시간 전이어도, 그 대화가 띄운 에이전트가 아직 돌면 (도구 대기 중이라 기록이 조용해도)
        for sid in (S1, S2, S3):
            self.talk(sid, self.now - 10 * HOUR)
            self.live(sid)
        self.subagent(S1, "run1", age=2 * HOUR)
        self.subagent(S2, "done1", finished=True)
        self.subagent(S2, "stop1", interrupted=True)
        self.subagent(S3, "dead1", age=30 * HOUR)          # 하루 넘게 기록 없음 = 죽은 것으로
        out = self.candidates(S1, S2, S3)
        self.assertEqual(sorted(out["sleep"]), sorted([S2, S3]))
        self.assertEqual(out["skip"], {S1: "agent-running"})

    def test_hours_is_required(self):
        r = self.sb.run("sleep-candidates", S1, check=False)
        self.assertEqual(r.returncode, 2)
        r = self.sb.run("sleep-candidates", "--hours", "0", S1, check=False)
        self.assertEqual(r.returncode, 2)


if __name__ == "__main__":
    unittest.main()
