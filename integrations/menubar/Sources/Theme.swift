import Foundation
import SwiftUI

enum AMTheme {
    static let panelWidth: CGFloat = 432
    static let panelMinHeight: CGFloat = 180
    static let panelDefaultHeight: CGFloat = 460
    static let panelMaxHeight: CGFloat = 680
    static let panelRadius: CGFloat = 14
    static let cardRadius: CGFloat = 11
    static let subCardRadius: CGFloat = 8

    static let ok = Color(red: 0.22, green: 0.78, blue: 0.54)
    static let warn = Color(red: 0.96, green: 0.66, blue: 0.18)
    static let danger = Color(red: 0.94, green: 0.36, blue: 0.34)
    static let accentBlue = Color(red: 0.28, green: 0.56, blue: 0.98)

    static let surface = Color.primary.opacity(0.048)
    static let subSurface = Color.primary.opacity(0.038)

    static let quickFade = Animation.easeInOut(duration: 0.16)
    static let navFade = Animation.easeInOut(duration: 0.18)
    static let meterFade = Animation.easeInOut(duration: 0.24)
    static let quickEase = Animation.easeInOut(duration: 0.15)

    static func colorForRemaining(_ rem: Double) -> Color {
        if rem <= 15 { return danger }
        if rem <= 40 { return warn }
        return ok
    }
}

func friendlyWindowLabel(_ raw: String) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespaces)
    if trimmed == "168h" { return "7d" }
    if trimmed == "24h" { return "1d" }
    if trimmed.hasSuffix(" 168h") { return trimmed.replacingOccurrences(of: " 168h", with: " 7d") }
    if trimmed.hasSuffix(" 24h") { return trimmed.replacingOccurrences(of: " 24h", with: " 1d") }
    return trimmed
}

func parseISO8601Date(_ iso: String?) -> Date? {
    guard let iso, !iso.isEmpty else { return nil }
    let fractional = ISO8601DateFormatter()
    fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let d = fractional.date(from: iso) { return d }
    let plain = ISO8601DateFormatter()
    plain.formatOptions = [.withInternetDateTime]
    return plain.date(from: iso)
}

func relativeTimeString(_ iso: String?, now: Date = Date()) -> String? {
    guard let date = parseISO8601Date(iso) else { return nil }
    let secs = max(0, Int(now.timeIntervalSince(date)))
    if secs < 60 { return "刚刚" }
    let mins = secs / 60
    if mins < 60 { return "\(mins)m 前" }
    let hours = mins / 60
    if hours < 24 { return "\(hours)h 前" }
    let days = hours / 24
    return "\(days)d 前"
}

func shortClockTime(_ iso: String?) -> String {
    guard let date = parseISO8601Date(iso) else { return "" }
    let df = DateFormatter()
    df.dateFormat = "HH:mm"
    return "更新 \(df.string(from: date))"
}

extension View {
    @ViewBuilder
    func onChangeCompat<V: Equatable>(of value: V, perform action: @escaping () -> Void) -> some View {
        if #available(macOS 14.0, *) {
            self.onChange(of: value) { _, _ in
                action()
            }
        } else {
            self.onChange(of: value) { _ in
                action()
            }
        }
    }
}
