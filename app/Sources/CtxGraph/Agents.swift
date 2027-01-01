import AppKit
import SwiftUI

/// 대화가 부른 서브에이전트: 카드 밑에 매달린 배지(개수), 누르면 에이전트 줄이 펼쳐진다.
/// 실행 중인 에이전트는 접혀 있어도 보인다. web-fetch 는 기본으로 개수만 (설정 → Claude Code → 에이전트).
/// 에이전트는 맥락 연결의 끝이 될 수 없다 (서브에이전트 안에서는 맥락을 넣는 훅이 안 불림) — 보기 전용.
struct AgentStack: View {
    @EnvironmentObject var store: GraphStore
    let sessionID: String
    let list: [AgentInfo]
    let card: CGRect                     // 부른 대화 카드 (판 안 좌표)
    var labelScale: CGFloat = 1          // 배지·목록이 화면에서 9pt 밑으로 안 줄게

    static let width: CGFloat = 236
    static let badgeHeight: CGFloat = 20
    static let rowHeight: CGFloat = 22
    static let gap: CGFloat = 4
    static let maxRows = 10
    static let indent: CGFloat = 12

    private enum Row: Identifiable {
        case agent(AgentInfo, depth: Int)
        case more(Int)
        var id: String {
            switch self {
            case .agent(let a, _): return a.id
            case .more: return "more"
            }
        }
    }

    var body: some View {
        let now = Date().timeIntervalSince1970
        let shown = store.agentsWebFetch ? list : list.filter { !$0.isWebFetch }
        let hiddenWeb = list.count - shown.count
        let running = shown.filter { store.agentState($0, now: now) == .running }
        let expanded = store.expandedAgents.contains(sessionID)
        let rows = rows(shown, running: Set(running.map(\.id)), expanded: expanded)
        let height = Self.badgeHeight + CGFloat(rows.count) * (Self.gap + Self.rowHeight)

        return ZStack(alignment: .topLeading) {
            if !rows.isEmpty {
                Rail(rows: rows.map { row -> Int in if case .agent(_, let d) = row { return d } else { return 0 } })
                    .stroke(Ink.ringHover, style: StrokeStyle(lineWidth: 1, dash: [2, 2]))
                    .frame(width: Self.width, height: height)
                    .allowsHitTesting(false)
            }
            VStack(alignment: .leading, spacing: Self.gap) {
                badge(shown: shown.count, running: running.count, hiddenWeb: hiddenWeb, expanded: expanded)
                ForEach(rows) { row in
                    switch row {
                    case .agent(let a, let d):
                        AgentChip(agent: a, state: store.agentState(a, now: now),
                                  selected: store.selection == .agent(a.id),
                                  width: Self.width - Self.chipX(d))
                            .padding(.leading, Self.chipX(d))
                    case .more(let n):
                        Button { store.selection = .node(sessionID) } label: {
                            Text("…외 \(n)개 — 인스펙터에서 보기")
                                .font(.system(size: 10.5, design: .monospaced))
                                .foregroundStyle(Ink.meta)
                                .frame(height: Self.rowHeight)
                        }
                        .buttonStyle(.plain)
                        .padding(.leading, Self.chipX(0))
                    }
                }
            }
        }
        .frame(width: Self.width, height: height, alignment: .topLeading)
        // 배지와 펼친 목록을 한 덩어리로 키운다 (배지만 키우면 밑의 목록을 가린다)
        .scaleEffect(labelScale, anchor: .topLeading)
        .position(x: card.minX + 10 + Self.width / 2, y: card.maxY + 6 + height / 2)
    }

    static func chipX(_ depth: Int) -> CGFloat { 18 + CGFloat(min(depth, 3)) * indent }

    /// 펼치면 최근 것부터, 에이전트가 부른 에이전트는 바로 밑에 들여서. 접혀 있으면 실행 중인 것만.
    private func rows(_ shown: [AgentInfo], running: Set<String>, expanded: Bool) -> [Row] {
        let tree = Self.ordered(shown)
        if !expanded { return tree.filter { running.contains($0.0.id) }.map { Row.agent($0.0, depth: $0.1) } }
        if tree.count <= Self.maxRows { return tree.map { Row.agent($0.0, depth: $0.1) } }
        return tree.prefix(Self.maxRows).map { Row.agent($0.0, depth: $0.1) } + [.more(tree.count - Self.maxRows)]
    }

    static func ordered(_ xs: [AgentInfo]) -> [(AgentInfo, Int)] {
        let ids = Set(xs.map(\.id))
        var kids: [String: [AgentInfo]] = [:]
        var roots: [AgentInfo] = []
        for a in xs {
            if let p = a.parentAgent, p != a.id, ids.contains(p) { kids[p, default: []].append(a) } else { roots.append(a) }
        }
        var out: [(AgentInfo, Int)] = []
        var seen = Set<String>()
        func walk(_ a: AgentInfo, _ d: Int) {
            guard seen.insert(a.id).inserted else { return }
            out.append((a, d))
            for k in kids[a.id] ?? [] { walk(k, d + 1) }
        }
        for r in roots.reversed() { walk(r, 0) }
        for a in xs where !seen.contains(a.id) { walk(a, 0) }     // 고리(이상한 기록)도 빠뜨리지 않게
        return out
    }

    @ViewBuilder
    private func badge(shown: Int, running: Int, hiddenWeb: Int, expanded: Bool) -> some View {
        let expandable = shown > running || (expanded && shown > 0)
        HStack(spacing: 5) {
            if expandable {
                Image(systemName: expanded ? "chevron.down" : "chevron.right")
                    .font(.system(size: 8, weight: .bold))
            }
            badgeText(shown: shown, running: running, hiddenWeb: hiddenWeb)
        }
        .font(.system(size: 10.5, design: .monospaced))
        .foregroundStyle(Ink.meta)
        .padding(.horizontal, 7)
        .frame(height: Self.badgeHeight)
        .background(RoundedRectangle(cornerRadius: 5, style: .continuous).fill(Ink.card))
        .overlay(RoundedRectangle(cornerRadius: 5, style: .continuous).strokeBorder(Ink.ring))
        .contentShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
        .onTapGesture { if expandable { store.toggleAgents(sessionID) } else { store.selection = .node(sessionID) } }
        .help(expandable ? (expanded ? String(localized: "에이전트 목록 접기") : String(localized: "이 대화가 부른 에이전트 펼치기"))
              : String(localized: "web-fetch 에이전트는 개수만 보여요 (설정 → Claude Code 에서 목록에 넣을 수 있어요)"))
        .accessibilityLabel(String(localized: "이 대화가 부른 에이전트"))
    }

    private func badgeText(shown: Int, running: Int, hiddenWeb: Int) -> Text {
        var parts: [Text] = []
        if shown > 0 { parts.append(Text("에이전트 \(shown)")) }
        if running > 0 { parts.append(Text("실행 중 \(running)").foregroundColor(Ink.flowText)) }
        if hiddenWeb > 0 { parts.append(Text(verbatim: "web \(hiddenWeb)")) }
        return parts.dropFirst().reduce(parts.first ?? Text(verbatim: "")) { $0 + Text(verbatim: " · ") + $1 }
    }

    /// 배지 왼쪽에서 내려오는 점선과, 줄마다 가로 눈금
    private struct Rail: Shape {
        let rows: [Int]               // 줄마다 들여쓰기 깊이
        func path(in rect: CGRect) -> Path {
            var p = Path()
            let x: CGFloat = 9
            var y = AgentStack.badgeHeight
            var last = y
            for d in rows {
                let mid = y + AgentStack.gap + AgentStack.rowHeight / 2
                p.move(to: CGPoint(x: x, y: mid))
                p.addLine(to: CGPoint(x: AgentStack.chipX(d) - 2, y: mid))
                last = mid
                y += AgentStack.gap + AgentStack.rowHeight
            }
            p.move(to: CGPoint(x: x, y: AgentStack.badgeHeight))
            p.addLine(to: CGPoint(x: x, y: last))
            return p
        }
    }
}

/// 에이전트 한 줄: 상태 점 · 설명 · 종류. 누르면 인스펙터에 지시·보고.
struct AgentChip: View {
    @EnvironmentObject var store: GraphStore
    let agent: AgentInfo
    let state: AgentInfo.State
    let selected: Bool
    let width: CGFloat
    @State private var hovering = false

    var body: some View {
        HStack(spacing: 6) {
            AgentDot(state: state)
            Text(agent.description)
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(state == .stopped ? Ink.meta : Ink.title)
                .lineLimit(1)
            Spacer(minLength: 4)
            Text(verbatim: agent.kindLabel)
                .font(.system(size: 10, design: .monospaced))
                .foregroundStyle(Ink.meta)
                .lineLimit(1)
        }
        .padding(.horizontal, 8)
        .frame(width: width, height: AgentStack.rowHeight)
        .background(RoundedRectangle(cornerRadius: 5, style: .continuous).fill(hovering ? Ink.cardHover : Ink.card))
        .overlay(RoundedRectangle(cornerRadius: 5, style: .continuous)
            .strokeBorder(border, lineWidth: selected || state == .running ? 1.5 : 1))
        .contentShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
        .onHover { hovering = $0 }
        .onTapGesture { EdgePeek.shared.hide(); store.selection = .agent(agent.id) }
        .contextMenu {
            Button("지시·보고 보기") { store.selection = .agent(agent.id) }
            Button("Finder 에서 기록 파일 보기") { AgentActions.reveal(agent) }
        }
        .help(helpText)
    }

    private var helpText: String {
        var parts = [AgentActions.stateText(state), agent.kindLabel]
        if let m = agent.model { parts.append(m) }
        return agent.description + "\n" + parts.joined(separator: " · ")
    }

    private var border: Color {
        if selected { return Ink.title.opacity(0.6) }
        if state == .running { return Ink.flow.opacity(0.55) }
        return hovering ? Ink.ringHover : Ink.ring
    }
}

/// 실행 중 = 노란 점(깜빡임), 끝남 = 회색 점, 멈춤 = 빈 원
struct AgentDot: View {
    let state: AgentInfo.State
    @State private var dim = false

    var body: some View {
        Group {
            switch state {
            case .running: Circle().fill(Ink.flow).opacity(dim ? 0.3 : 1)
            case .done: Circle().fill(Ink.pipe)
            case .stopped: Circle().strokeBorder(Ink.meta, lineWidth: 1.2)
            }
        }
        .frame(width: 7, height: 7)
        .task(id: state) {
            dim = false
            guard state == .running, !Motion.reduced else { return }
            withAnimation(.easeInOut(duration: 0.9).repeatForever(autoreverses: true)) { dim = true }
        }
        .accessibilityLabel(AgentActions.stateText(state))
    }
}

@MainActor
enum AgentActions {
    static func stateText(_ s: AgentInfo.State) -> String {
        switch s {
        case .running: return String(localized: "실행 중")
        case .stopped: return String(localized: "멈춤")
        case .done: return String(localized: "끝남")
        }
    }

    static func reveal(_ a: AgentInfo) {
        guard !a.path.isEmpty else { return }
        NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: a.path)])
    }
}

/// 인스펙터: 에이전트 하나 — 상태·종류·모델·시간, 받은 지시, 보고(안 끝났으면 마지막 글)
struct AgentInspector: View {
    @EnvironmentObject var store: GraphStore
    @EnvironmentObject var terms: TerminalManager
    let agent: AgentInfo
    @State private var detail: GraphStore.AgentDetail?

    var body: some View {
        let state = store.agentState(agent)
        let children = (store.agents[agent.sessionID] ?? []).filter { $0.parentAgent == agent.id }
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(agent.description)
                        .font(.system(size: 16, weight: .semibold))
                        .textSelection(.enabled)
                    (Text(verbatim: agent.kindLabel + " · ") + Text(agent.background ? "백그라운드" : "기다리며 실행"))
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(.secondary)
                }

                Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 6) {
                    GridRow {
                        Text("상태").foregroundStyle(.secondary)
                        HStack(spacing: 6) {
                            AgentDot(state: state)
                            Text(AgentActions.stateText(state))
                        }
                    }
                    GridRow {
                        Text("inspector.model").foregroundStyle(.secondary)
                        Text(verbatim: agent.model ?? "—").textSelection(.enabled)
                    }
                    GridRow {
                        Text("시작").foregroundStyle(.secondary)
                        Text(Fmt.ago(agent.startedAt))
                    }
                    if let s = agent.startedAt, let e = agent.lastAt, e >= s {
                        GridRow {
                            Text(state == .running ? "지금까지" : "걸린 시간").foregroundStyle(.secondary)
                            Text(Fmt.duration((state == .running ? Date().timeIntervalSince1970 : e) - s))
                        }
                    }
                    GridRow {
                        Text("부른 대화").foregroundStyle(.secondary)
                        Button(store.title(agent.sessionID)) { store.selection = .node(agent.sessionID) }
                            .buttonStyle(.link)
                            .lineLimit(1)
                    }
                    if let p = agent.parentAgent, let pa = store.agent(p) {
                        GridRow {
                            Text("상위 에이전트").foregroundStyle(.secondary)
                            Button(pa.description) { store.selection = .agent(p) }
                                .buttonStyle(.link)
                                .lineLimit(1)
                        }
                    }
                }
                .font(.system(size: 12))

                HStack {
                    Button("부른 대화 열기") { store.selection = nil; terms.open(agent.sessionID) }
                    Button("기록 파일 보기") { AgentActions.reveal(agent) }
                        .help("Finder 에서 이 에이전트의 기록(.jsonl)을 보여 줘요")
                }

                Divider()

                textSection(title: Text("받은 지시"), body: detail?.prompt,
                            empty: Text("지시를 읽지 못했어요."))
                textSection(title: agent.finished ? Text("보고") : Text("마지막 글"), body: detail?.report,
                            empty: state == .running ? Text("아직 보고 전이에요.") : Text("남긴 글이 없어요."))

                if !children.isEmpty {
                    Divider()
                    AgentList(title: Text("이 에이전트가 부른 에이전트"), list: children)
                }
            }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .task(id: "\(agent.id)|\(agent.mtime)") { detail = store.agentDetail(agent.id) }
    }

    @ViewBuilder
    private func textSection(title: Text, body: String?, empty: Text) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            title.font(.headline)
            if let body, !body.isEmpty {
                Text(body)
                    .font(.system(size: 12))
                    .lineSpacing(2)
                    .textSelection(.enabled)
            } else {
                empty.font(.system(size: 12)).foregroundStyle(.secondary)
            }
        }
    }
}

/// 에이전트 목록 (노드 인스펙터·에이전트 인스펙터): 최근 것부터, 누르면 그 에이전트로
struct AgentList: View {
    @EnvironmentObject var store: GraphStore
    let title: Text
    let list: [AgentInfo]

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                title.font(.headline)
                Spacer()
                Text("\(list.count)개").font(.system(size: 11)).foregroundStyle(.secondary).monospacedDigit()
            }
            ForEach(list.reversed()) { a in
                Button { store.selection = .agent(a.id) } label: {
                    HStack(spacing: 6) {
                        AgentDot(state: store.agentState(a))
                        Text(a.description).lineLimit(1)
                        Spacer(minLength: 6)
                        Text(verbatim: a.kindLabel)
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(.secondary)
                        Text(Fmt.ago(a.startedAt))
                            .foregroundStyle(.secondary)
                            .monospacedDigit()
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .font(.system(size: 12))
    }
}
