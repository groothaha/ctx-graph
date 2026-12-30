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
}

PLURALS = {
    " · 노드 %lld": (" · %lld node", " · %lld nodes"),
}
