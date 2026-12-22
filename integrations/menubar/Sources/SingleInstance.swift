import Darwin
import Foundation

var singleInstanceLockFd: Int32 = -1
let openPopoverNotification = Notification.Name("com.agentmanager.menubar.openPopover")

func acquireSingleInstanceLock() -> Bool {
    let lockPath = "/tmp/agent-manager-menubar-\(getuid()).lock"
    let fd = open(lockPath, O_CREAT | O_RDWR, 0o600)
    guard fd >= 0 else { return false }
    if flock(fd, LOCK_EX | LOCK_NB) != 0 {
        close(fd)
        return false
    }
    let pidText = "\(getpid())\n"
    ftruncate(fd, 0)
    _ = pidText.withCString { write(fd, $0, strlen($0)) }
    singleInstanceLockFd = fd
    return true
}

var appVersionString: String {
    Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.6.1"
}

func compareSemVer(_ lhs: String, _ rhs: String) -> ComparisonResult {
    let clean: (String) -> [Int] = { raw in
        raw.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "^v", with: "", options: .regularExpression)
            .split(separator: "-")
            .first?
            .split(separator: ".")
            .map { Int($0) ?? 0 } ?? []
    }
    let a = clean(lhs)
    let b = clean(rhs)
    let count = max(a.count, b.count)
    for idx in 0..<count {
        let av = idx < a.count ? a[idx] : 0
        let bv = idx < b.count ? b[idx] : 0
        if av < bv { return .orderedAscending }
        if av > bv { return .orderedDescending }
    }
    return .orderedSame
}
