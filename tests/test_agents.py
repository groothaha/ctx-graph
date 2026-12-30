"""서브에이전트: scan 이 그래프에 있는 대화의 <기록>/subagents/ 를 agents 표로 옮기는지.

Claude Code 의 실제 모양 (2.1.358, 2026-12 확인):
- agent-<id>.jsonl 첫 줄 = 받은 지시(user), 끝의 assistant 글 = 보고. 기록 줄에는 isSidechain: true.
- agent-<id>.meta.json 의 finished 는 끝나야 생긴다. TaskStop 으로 멈추면 finished 없이
  '[Request interrupted by user for tool use]' user 줄로 끝난다.
- 중첩 에이전트는 같은 폴더에, meta 의 parentAgentId 로 부른 에이전트를 가리킨다.
"""
from __future__ import annotations

import json
import os
import time
import unittest

from support import A, B, Sandbox, compact, two_conversations


def iso(t: float) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(t))


T = 1798600000.0


class AgentsTest(unittest.TestCase):
    def setUp(self):
        self.sb = Sandbox("ko")
        two_conversations(self.sb)
        self.sb.run("remove", B)         # A 만 그래프에 (B 는 대화 목록에만)

    def tearDown(self):
        self.sb.close()

    def agent(self, sid: str, aid: str, *, kind: str = "general-purpose", desc: str = "Look into it",
              prompt: str = "Find the thing.", report: str | None = "Found it.", finished: bool = True,
              background: bool = False, parent: str | None = None, interrupted: bool = False,
              model: str = "claude-haiku-5-5", filler: int = 0, start: float = T) -> None:
        d = self.sb.transcript_path(sid).with_suffix("") / "subagents"
        d.mkdir(parents=True, exist_ok=True)
        base = {"isSidechain": True, "agentId": aid, "sessionId": sid}
        lines = [compact({**base, "type": "user", "message": {"role": "user", "content": prompt},
                          "timestamp": iso(start)}),
                 compact({**base, "type": "attachment", "attachment": {"type": "environment"}, "timestamp": iso(start)}),
                 compact({**base, "type": "assistant", "timestamp": iso(start + 5),
                          "message": {"model": model, "role": "assistant",
                                      "content": [{"type": "tool_use", "id": "t1", "name": "Bash", "input": {}}]}}),
                 compact({**base, "type": "user", "timestamp": iso(start + 9),
                          "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t1",
                                                                   "content": "ok"}]}})]
        if report is not None:
            lines.append(compact({**base, "type": "assistant", "timestamp": iso(start + 12),
                                  "message": {"model": model, "role": "assistant",
                                              "content": [{"type": "text", "text": report}]}}))
        if filler:      # 보고 뒤에 붙는 시각 없는 큰 메타데이터 줄 (Claude Code 가 실제로 붙임)
            lines += [compact({"type": "api-request-blob", "blob": "x" * 60000}) for _ in range(filler)]
        if interrupted:
            lines.append(compact({**base, "type": "user", "timestamp": iso(start + 20), "interruptedBySystem": True,
                                  "message": {"role": "user", "content": [
                                      {"type": "text", "text": "[Request interrupted by user for tool use]"}]}}))
        (d / f"agent-{aid}.jsonl").write_text("\n".join(lines) + "\n")
        meta = {"agentType": kind, "description": desc, "toolUseId": "toolu_x", "spawnDepth": 2 if parent else 1,
                "requestShape": "background" if background else "foreground", "model": "haiku"}
        if parent:
            meta["parentAgentId"] = parent
        if finished:
            meta["finished"] = True
        (d / f"agent-{aid}.meta.json").write_text(json.dumps(meta))

    def rows(self) -> dict[str, dict]:
        return {r["agent_id"]: dict(r) for r in self.sb.q("SELECT * FROM agents")}

    def test_scan_reads_agents_of_graph_nodes_only(self):
        self.agent(A, "a1", desc="Survey the docs", prompt="Read the docs and report.", report="Docs say X.")
        self.agent(A, "a2", kind="web-fetch", desc="Fetch page", report="Page text")
        self.agent(A, "a3", desc="Nested helper", parent="a1", start=T + 3)
        self.agent(A, "a4", desc="Still going", finished=False, background=True, report=None, start=T + 1)
        self.agent(B, "b1", desc="Not in graph")
        self.sb.run("scan")
        r = self.rows()
        self.assertEqual(set(r), {"a1", "a2", "a3", "a4"}, "그래프에 없는 B 의 에이전트는 안 읽음")
        a1 = r["a1"]
        self.assertEqual((a1["session_id"], a1["kind"], a1["description"], a1["model"]),
                         (A, "general-purpose", "Survey the docs", "claude-haiku-5-5"))
        self.assertEqual((a1["prompt"], a1["report"], a1["finished"], a1["interrupted"], a1["background"]),
                         ("Read the docs and report.", "Docs say X.", 1, 0, 0))
        self.assertAlmostEqual(a1["started_at"], T, places=0)
        self.assertAlmostEqual(a1["last_at"], T + 12, places=0)
        self.assertEqual(r["a2"]["kind"], "web-fetch")
        self.assertEqual(r["a3"]["parent_agent"], "a1")
        self.assertEqual((r["a4"]["finished"], r["a4"]["interrupted"], r["a4"]["background"], r["a4"]["report"]),
                         (0, 0, 1, None))

    def test_stopped_agent_is_marked_interrupted(self):
        self.agent(A, "s1", finished=False, report=None, interrupted=True, background=True)
        self.sb.run("scan")
        r = self.rows()["s1"]
        self.assertEqual((r["finished"], r["interrupted"]), (0, 1))

    def test_finished_agent_is_not_interrupted_even_if_it_ends_that_way(self):
        self.agent(A, "f1", interrupted=True)        # 끝났다고 적힌 게 우선
        self.sb.run("scan")
        self.assertEqual(self.rows()["f1"]["interrupted"], 0)

    def test_report_found_beyond_the_first_tail_window(self):
        self.agent(A, "big", report="The final answer.", filler=6)      # 보고 뒤에 약 360KB
        self.sb.run("scan")
        self.assertEqual(self.rows()["big"]["report"], "The final answer.")

    def test_rescan_follows_changes_and_removals(self):
        self.agent(A, "r1", finished=False, report=None)
        self.sb.run("scan")
        self.assertEqual(self.rows()["r1"]["finished"], 0)
        time.sleep(0.01)
        self.agent(A, "r1", report="Done now.")                        # 끝남: 보고 + finished
        self.sb.run("scan")
        r = self.rows()["r1"]
        self.assertEqual((r["finished"], r["report"]), (1, "Done now."))
        os.remove(r["path"])
        self.sb.run("scan")
        self.assertNotIn("r1", self.rows(), "파일이 없어진 에이전트는 지움")
        self.agent(A, "r2")
        self.sb.run("scan")
        self.assertIn("r2", self.rows())
        self.sb.run("remove", A)
        self.sb.run("scan")
        self.assertEqual(self.rows(), {}, "그래프에서 뺀 대화의 에이전트도 지움")

    def test_unchanged_files_are_not_reread(self):
        self.agent(A, "c1")
        self.sb.run("scan")
        self.sb.x("UPDATE agents SET report='cached' WHERE agent_id='c1'")
        self.sb.run("scan")
        self.assertEqual(self.rows()["c1"]["report"], "cached", "파일이 그대로면 다시 읽지 않음")

    def test_agents_command_lists_without_long_texts(self):
        self.agent(A, "l1", start=T + 10)
        self.agent(A, "l2", start=T)
        out = json.loads(self.sb.run("agents", A[:8]).stdout)
        self.assertEqual([a["agent_id"] for a in out], ["l2", "l1"], "시작 순서")
        self.assertNotIn("prompt", out[0])
        self.assertNotIn("report", out[0])
        self.assertEqual(self.sb.run("agents", check=False).returncode, 2)

    def test_broken_files_do_not_stop_the_scan(self):
        self.agent(A, "ok1")
        d = self.sb.transcript_path(A).with_suffix("") / "subagents"
        (d / "agent-bad.jsonl").write_text("{not json\n")
        (d / "agent-bad.meta.json").write_text("[1, 2")
        self.sb.run("scan")
        r = self.rows()
        self.assertIn("ok1", r)
        self.assertEqual((r["bad"]["kind"], r["bad"]["description"], r["bad"]["prompt"]), ("agent", "bad", None))


if __name__ == "__main__":
    unittest.main()
