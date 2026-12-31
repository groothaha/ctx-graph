"""English for strings only the cross-platform app uses (merged into ui/js/en.js by export_i18n.py).
Shared strings stay in app/Localization/en.py so both apps say the same thing."""

EN = {
    "이 공간은 비어 있어요": "This workspace is empty",
    "/ctx 로 대화를 추가하면 여기에 보여요. 이 버전은 아직 보기 전용이에요.":
        "Conversations you add with /ctx show up here. This version is view-only for now.",
    "그래프를 읽지 못했어요: %@": "Couldn't read the graph: %@",
    " · 노드 %lld": " · %lld nodes",
    "인스펙터": "Inspector",
    "미리보기에서는 터미널을 열 수 없어요": "Terminals don't open in the browser preview",
    "터미널 탭": "Terminal tabs",
    "터미널 패널 크기": "Terminal panel size",
    "이 탭은 다른 창에 열려 있어요": "This tab is open in another window",
    "Mac 앱이나 다른 CtxGraph 창이 이 탭을 보여 주고 있어요. 여기로 가져오면 그쪽에서는 떨어져요.":
        "The Mac app or another CtxGraph window is showing this tab. Bring it here and it leaves that window.",
    "여기로 가져오기": "Bring Here",
    "%@ 명령을 찾지 못했어요 — 앱과 같은 폴더에 있어야 해요": "Couldn't find the %@ program — it belongs in the same folder as the app",
    "대화 두 개를 그래프에 넣고 잇기": "Put two conversations in the graph and link them",
    "Claude Code 에서 /ctx 를 입력하면 지금 대화가 그래프에 들어가요. 다른 대화와 이어 달라고 하면 화살표가 생겨요. 카드를 더블클릭하면 오른쪽 터미널에서 이어서 써요.":
        "Type /ctx in Claude Code to add that conversation to the graph, then ask it to link another one and an arrow appears. Double-click a card to keep working in the terminal on the right.",
    "Mac 앱이 넣은 훅": "installed by the Mac app",
    "설정": "Settings",
    "훅이 실행하는 명령": "Hook program",
    "Mac 앱이 넣은 훅이 들어 있어요. 이 앱도 같은 데이터로 그대로 써서 바꾸지 않아요.":
        "The Mac app installed these hooks. This app uses the same data, so it leaves them as they are.",
    "이 데이터는 더 새 CtxGraph 가 만든 형식이라 고치지 않아요": "This data comes from a newer CtxGraph, so it isn't changed",
    "끌어서 그래프에 놓거나 더블클릭해서 추가": "Drag onto the graph, or double-click to add",
    "시스템 고정폭 글꼴 (한글 사이가 조금 벌어져요)": "System monospace font (Korean looks slightly spaced out)",
    "폴더 열기": "Open Folder",
    "잠재워 둠": "Asleep",
}

PLURALS = {
    " · 노드 %lld": (" · %lld node", " · %lld nodes"),
}
