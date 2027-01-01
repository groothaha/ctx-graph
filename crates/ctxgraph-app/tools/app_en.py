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
    "CtxGraph 플러그인": "CtxGraph plugin",
    "켜져 있어요 · CtxGraph 플러그인": "On · CtxGraph plugin",
    "CtxGraph 플러그인 (Claude Code)": "CtxGraph plugin (Claude Code)",
    "«%@» v%lld 가 «%@» 에 들어갔어요": "«%@» v%lld went into «%@»",
    "플러그인의 /ctx 를 써요": "The plugin's /ctx",
    "Claude Code 의 CtxGraph 플러그인이 훅과 /ctx 를 맡고 있어요. 이 앱은 같은 데이터를 보여 줘요. 플러그인을 끄면 여기서 켤 수 있어요.":
        "CtxGraph's Claude Code plugin handles the hooks and /ctx. This app shows the same data. Turn the plugin off to turn the hooks on here.",
    "설정": "Settings",
    "훅이 실행하는 명령": "Hook program",
    "Mac 앱이 넣은 훅이 들어 있어요. 이 앱도 같은 데이터로 그대로 써서 바꾸지 않아요.":
        "The Mac app installed these hooks. This app uses the same data, so it leaves them as they are.",
    "이 데이터는 더 새 CtxGraph 가 만든 형식이라 고치지 않아요": "This data comes from a newer CtxGraph, so it isn't changed",
    "끌어서 그래프에 놓거나 더블클릭해서 추가": "Drag onto the graph, or double-click to add",
    "시스템 고정폭 글꼴 (한글 사이가 조금 벌어져요)": "System monospace font (Korean looks slightly spaced out)",
    "폴더 열기": "Open Folder",
    "잠재워 둠": "Asleep",
    "업데이트": "Updates",
    "최신 버전이에요 (%@)": "You have the latest version (%@)",
    "업데이트를 확인하지 못했어요: %@": "Couldn't check for updates: %@",
    "업데이트를 내려받는 중…": "Downloading the update…",
    "업데이트를 내려받는 중… %lld%%": "Downloading the update… %lld%%",
    "업데이트를 설치하지 못했어요: %@": "The update didn't install: %@",
    "CtxGraph %@ 이 나왔어요": "CtxGraph %@ is available",
    "업데이트하고 다시 시작": "Update and restart",
    "나중에": "Later",
    "%@ 이 나왔어요": "%@ is available",
    "최신 버전이에요": "Up to date",
    "%@ 에 확인": "checked at %@",
    "아직 확인하지 않았어요": "Not checked yet",
    "앱을 켤 때와 하루에 한 번 GitHub 의 최신 릴리스를 확인해요. 받은 파일은 프로젝트 서명 키로 확인한 뒤에만 설치하고, 설치하면 앱이 다시 시작해요. 터미널 탭의 대화는 끊기지 않고 이어져요.": "CtxGraph looks at the latest GitHub release when it starts and once a day. A download is installed only after it checks out against the project's signing key, and the app then restarts. Conversations in terminal tabs carry on.",
    "Mac 에서는 Mac 앱(Releases·Homebrew)으로 업데이트해요.": "On a Mac, updates come with the Mac app (Releases or Homebrew).",
    "설치 파일로 설치한 앱이 아니라서 스스로 업데이트하지 않아요.": "This copy wasn't installed with an installer, so it doesn't update itself.",
    "버전": "Version",
    "새 버전을 알아서 확인하기": "Check for updates automatically",
    "지금 확인": "Check now",
}

PLURALS = {
    " · 노드 %lld": (" · %lld node", " · %lld nodes"),
}
