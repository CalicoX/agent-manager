import AppKit
import SwiftUI

struct HeightReader: View {
    let onChange: (CGFloat) -> Void

    var body: some View {
        GeometryReader { geo in
            Color.clear
                .preference(key: ViewHeightKey.self, value: geo.size.height)
        }
        .onPreferenceChange(ViewHeightKey.self) { height in
            if height > 0 {
                onChange(height)
            }
        }
    }
}

private struct ViewHeightKey: PreferenceKey {
    static var defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = max(value, nextValue())
    }
}

struct IconActionButton: View {
    let systemName: String
    let helpText: String
    var isActive: Bool = false
    var isDisabled: Bool = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(.system(size: 13, weight: .medium))
                .foregroundColor(isActive ? AMTheme.accentBlue : .secondary)
                .frame(width: 28, height: 28)
                .background(isActive ? AMTheme.accentBlue.opacity(0.14) : Color.primary.opacity(0.045))
                .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
                .animation(AMTheme.quickEase, value: isActive)
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .help(helpText)
    }
}

struct HotkeyPill: View {
    let spec: String

    var body: some View {
        HStack(spacing: 3) {
            ForEach(Array(formatHotkeyTokens(spec).enumerated()), id: \.offset) { _, token in
                Text(token)
                    .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                    .foregroundColor(.secondary)
            }
        }
        .padding(.horizontal, 7)
        .padding(.vertical, 2.5)
        .background(Color.primary.opacity(0.07))
        .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
    }
}

func formatHotkeyTokens(_ spec: String) -> [String] {
    let parts = spec.lowercased().split(separator: "+").map { String($0) }
    var out: [String] = []
    for p in parts {
        switch p {
        case "ctrl", "control": out.append("⌃")
        case "opt", "option", "alt": out.append("⌥")
        case "shift": out.append("⇧")
        case "cmd", "command": out.append("⌘")
        case "space": out.append("Space")
        default: out.append(p.uppercased())
        }
    }
    return out
}

func formatHotkeyBadge(_ spec: String) -> String {
    formatHotkeyTokens(spec).joined(separator: " ")
}

struct HotkeyRecorderRow: View {
    let label: String
    let spec: String
    let isRecording: Bool
    let conflictWarning: String?
    let onStartRecording: () -> Void
    let onClear: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
                Text(label).font(.system(size: 12.5))
                Spacer(minLength: 8)
                Button(action: onStartRecording) {
                    Text(
                        isRecording
                            ? "请按下快捷键..."
                            : spec.isEmpty
                                ? "点击录制"
                                : formatHotkeyBadge(spec)
                    )
                    .font(.system(size: 11.5, weight: .medium, design: .monospaced))
                    .foregroundColor(isRecording ? AMTheme.accentBlue : (spec.isEmpty ? .secondary : .primary))
                    .padding(.horizontal, 9)
                    .padding(.vertical, 4)
                    .background(
                        isRecording
                            ? AMTheme.accentBlue.opacity(0.16)
                            : Color.primary.opacity(0.065)
                    )
                    .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                }
                .buttonStyle(.plain)
                .help("点击后按下包含修饰键（⌃/⌥/⇧/⌘）的组合键，Esc 取消")

                if !spec.isEmpty && !isRecording {
                    Button(action: onClear) {
                        Image(systemName: "xmark.circle.fill")
                            .font(.system(size: 12))
                            .foregroundColor(.secondary.opacity(0.7))
                    }
                    .buttonStyle(.plain)
                    .help("清除快捷键")
                }
            }
            if let conflictWarning {
                Text(conflictWarning)
                    .font(.system(size: 10))
                    .foregroundColor(AMTheme.warn)
            }
        }
    }
}
