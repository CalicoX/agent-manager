import AppKit
import Darwin
import Foundation

// Enforce strictly single instance before launching NSApplication.
if !acquireSingleInstanceLock() {
    DistributedNotificationCenter.default().postNotificationName(
        openPopoverNotification,
        object: nil,
        userInfo: nil,
        deliverImmediately: true
    )
    RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.15))
    exit(0)
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = AppDelegate()
app.delegate = delegate
app.run()
