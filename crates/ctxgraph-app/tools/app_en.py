"""English for strings only the cross-platform app uses (merged into ui/js/en.js by export_i18n.py).
Shared strings stay in app/Localization/en.py so both apps say the same thing."""

EN = {
    "이 공간은 비어 있어요": "This workspace is empty",
    "/ctx 로 대화를 추가하면 여기에 보여요. 이 버전은 아직 보기 전용이에요.":
        "Conversations you add with /ctx show up here. This version is view-only for now.",
    "그래프를 읽지 못했어요: %@": "Couldn't read the graph: %@",
    " · 노드 %lld": " · %lld nodes",
    "인스펙터": "Inspector",
}

PLURALS = {
    " · 노드 %lld": (" · %lld node", " · %lld nodes"),
}
