import Darwin
import Foundation

// MARK: - CLI Runner

enum AgentManagerRunner {
    static func resolveCommand() -> (executable: String, baseArgs: [String]) {
        let fm = FileManager.default
        let env = ProcessInfo.processInfo.environment

        if let customBin = env["AGENT_MANAGER_BIN"] ?? env["SAGY_BIN"], fm.isExecutableFile(atPath: customBin) {
            return (customBin, [])
        }

        var hints: RuntimeHints?
        if let resURL = Bundle.main.resourceURL {
            let hintsURL = resURL.appendingPathComponent("runtime.json")
            if let data = try? Data(contentsOf: hintsURL) {
                hints = try? JSONDecoder().decode(RuntimeHints.self, from: data)
            }
        }

        let nodeBin = resolveNodeBinary(preferred: hints?.nodePath)

        if let resURL = Bundle.main.resourceURL {
            let bundled = resURL.appendingPathComponent("agent-manager-core/bin/agent-manager.mjs").path
            if fm.fileExists(atPath: bundled), let node = nodeBin {
                return (node, [bundled])
            }
            let legacyBundled = resURL.appendingPathComponent("sagy-core/bin/sagy.mjs").path
            if fm.fileExists(atPath: legacyBundled), let node = nodeBin {
                return (node, [legacyBundled])
            }
        }

        if let repoDir = hints?.repoDir {
            let repoBin = URL(fileURLWithPath: repoDir).appendingPathComponent("bin/agent-manager.mjs").path
            if fm.fileExists(atPath: repoBin), let node = nodeBin {
                return (node, [repoBin])
            }
        }

        let selfURL = URL(fileURLWithPath: CommandLine.arguments[0]).standardizedFileURL
        let siblingBin = selfURL.deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("bin/agent-manager.mjs").path
        if fm.fileExists(atPath: siblingBin), let node = nodeBin {
            return (node, [siblingBin])
        }

        return ("/usr/bin/env", ["agent-manager"])
    }

    private static func resolveNodeBinary(preferred: String?) -> String? {
        let fm = FileManager.default
        let home = NSHomeDirectory()
        var candidates: [String] = []
        if let preferred, !preferred.isEmpty {
            candidates.append(preferred)
        }
        candidates.append(contentsOf: [
            "/opt/homebrew/bin/node",
            "/usr/local/bin/node",
            "/usr/bin/node",
            "\(home)/.volta/bin/node",
            "\(home)/.asdf/shims/node",
            "\(home)/.local/share/mise/shims/node",
            "\(home)/.bun/bin/bun",
        ])

        for path in candidates where fm.isExecutableFile(atPath: path) {
            return path
        }
        return nil
    }

    @discardableResult
    static func run(
        _ args: [String],
        timeout: TimeInterval = 30.0,
        completion: @escaping (Int32, String, String) -> Void
    ) -> Process {
        let cmd = resolveCommand()
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: cmd.executable)
        proc.arguments = cmd.baseArgs + args

        var env = ProcessInfo.processInfo.environment
        let home = NSHomeDirectory()
        let extraPaths = [
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/usr/bin",
            "/bin",
            "\(home)/.local/bin",
            "\(home)/.bun/bin",
            "\(home)/.volta/bin",
            "\(home)/.npm-global/bin",
        ].joined(separator: ":")
        env["PATH"] = extraPaths + (env["PATH"].map { ":\($0)" } ?? "")
        proc.environment = env

        let outPipe = Pipe()
        let errPipe = Pipe()
        proc.standardOutput = outPipe
        proc.standardError = errPipe

        DispatchQueue.global(qos: .userInitiated).async {
            var timedOut = false
            let timeoutItem = DispatchWorkItem {
                guard proc.isRunning else { return }
                timedOut = true
                let pid = proc.processIdentifier
                proc.terminate()
                DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 1.0) {
                    if proc.isRunning && pid > 0 {
                        kill(pid, SIGKILL)
                    }
                }
            }

            do {
                try proc.run()
                if timeout > 0 {
                    DispatchQueue.global(qos: .utility).asyncAfter(
                        deadline: .now() + timeout,
                        execute: timeoutItem
                    )
                }

                // Read stdout and stderr concurrently to avoid pipe buffer deadlocks.
                let readGroup = DispatchGroup()
                var outData = Data()
                var errData = Data()

                readGroup.enter()
                DispatchQueue.global(qos: .userInitiated).async {
                    outData = outPipe.fileHandleForReading.readDataToEndOfFile()
                    readGroup.leave()
                }
                readGroup.enter()
                DispatchQueue.global(qos: .userInitiated).async {
                    errData = errPipe.fileHandleForReading.readDataToEndOfFile()
                    readGroup.leave()
                }

                readGroup.wait()
                proc.waitUntilExit()
                timeoutItem.cancel()

                let outStr = String(data: outData, encoding: .utf8) ?? ""
                var errStr = String(data: errData, encoding: .utf8) ?? ""
                let exitCode: Int32 = timedOut ? 124 : proc.terminationStatus
                if timedOut && errStr.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    errStr = "刷新超时，请稍后重试"
                }
                DispatchQueue.main.async {
                    completion(exitCode, outStr, errStr)
                }
            } catch {
                timeoutItem.cancel()
                DispatchQueue.main.async {
                    completion(1, "", error.localizedDescription)
                }
            }
        }
        return proc
    }
}

