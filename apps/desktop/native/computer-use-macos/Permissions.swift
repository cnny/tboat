import AppKit
import ApplicationServices
import CoreGraphics
import Darwin
import Foundation

enum Permissions {
    static let selfResponsibleEnv = "TBOAT_COMPUTER_USE_SELF_RESPONSIBLE"
    static let noDisclaimEnv = "TBOAT_COMPUTER_NO_DISCLAIM"

    /// Re-execs the helper in-place with `responsibility_spawnattrs_setdisclaim` so macOS TCC
    /// Accessibility and Screen Recording grants attach directly to `TBoat Computer Use.app`
    /// (`com.tboat.desktop.computer-use`) rather than the launching terminal or parent Electron app.
    static func ensureSelfResponsibleIfNeeded() {
        let env = ProcessInfo.processInfo.environment
        if let noDisclaim = env[noDisclaimEnv]?.lowercased(),
           noDisclaim == "1" || noDisclaim == "true" || noDisclaim == "yes" {
            return
        }
        if env[selfResponsibleEnv] == "1" {
            return
        }

        guard let getResp = PrivateAPIs.responsibilityGetPidResponsibleForPid,
              let setDisclaim = PrivateAPIs.responsibilitySpawnattrsSetdisclaim
        else {
            return
        }

        let currentPid = getpid()
        let responsiblePid = getResp(currentPid)
        if responsiblePid == currentPid {
            return
        }

        setenv(selfResponsibleEnv, "1", 1)

        var attr: posix_spawnattr_t?
        guard posix_spawnattr_init(&attr) == 0 else {
            return
        }
        defer {
            posix_spawnattr_destroy(&attr)
        }

        guard posix_spawnattr_setflags(&attr, Int16(POSIX_SPAWN_SETEXEC)) == 0 else {
            return
        }
        guard setDisclaim(&attr, 1) == 0 else {
            return
        }

        let execPath = Bundle.main.executablePath ?? CommandLine.arguments[0]
        let envp = tboatGetEnvironPtr().pointee
        let rc = posix_spawn(nil, execPath, nil, &attr, CommandLine.unsafeArgv, envp)
        // If posix_spawn with POSIX_SPAWN_SETEXEC returns, it failed; log and fall through.
        if rc != 0 {
            let reason = String(cString: strerror(rc))
            fputs("Warning: self-responsible posix_spawn failed (\(rc): \(reason)); continuing without disclaim.\n", stderr)
        }
    }

    static func isAccessibilityTrusted(prompt: Bool) -> Bool {
        if prompt {
            let options = ["AXTrustedCheckOptionPrompt": true] as CFDictionary
            return AXIsProcessTrustedWithOptions(options)
        }
        return AXIsProcessTrusted()
    }

    static func isScreenRecordingGranted(prompt: Bool) -> Bool {
        if prompt {
            return CGRequestScreenCaptureAccess()
        }
        return CGPreflightScreenCaptureAccess()
    }

    static func isScreenLocked() -> Bool {
        guard let dict = CGSessionCopyCurrentDictionary() as? [String: Any] else {
            return false
        }
        if let locked = dict["CGSSessionScreenIsLocked"] as? Bool {
            return locked
        }
        if let num = dict["CGSSessionScreenIsLocked"] as? NSNumber {
            return num.boolValue
        }
        return false
    }

    static func helperBundlePath() -> String {
        let bundleURL = Bundle.main.bundleURL
        if bundleURL.pathExtension == "app" {
            return bundleURL.path
        }
        if let execPath = Bundle.main.executablePath {
            let macOSDir = URL(fileURLWithPath: execPath).deletingLastPathComponent()
            let contentsDir = macOSDir.deletingLastPathComponent()
            let appDir = contentsDir.deletingLastPathComponent()
            if appDir.pathExtension == "app" {
                return appDir.path
            }
            return execPath
        }
        return CommandLine.arguments[0]
    }

    static func statusCLIJSON(promptAccessibility: Bool, promptScreenshots: Bool) -> JSONValue {
        let accessibility = isAccessibilityTrusted(prompt: promptAccessibility)
        let screenRecording = isScreenRecordingGranted(prompt: promptScreenshots)
        let screenLocked = isScreenLocked()
        return .object([
            "accessibility": .bool(accessibility),
            "screenRecording": .bool(screenRecording),
            "screenLocked": .bool(screenLocked),
            "helperBundleId": .string(kHelperEffectiveBundleId),
        ])
    }

    static func handlePermissionsRPC(params: [String: Any]) throws -> JSONValue {
        let reader = ParamReader(dict: params)
        let rawId = try reader.string("id")?.lowercased()
        let normalizedId: String?
        if let id = rawId {
            switch id {
            case "accessibility":
                normalizedId = "accessibility"
            case "screenshots", "screen_recording", "screenrecording":
                normalizedId = "screenshots"
            default:
                throw HelperError(.invalidArgument, "Invalid permission id '\(id)'. Expected 'accessibility' or 'screenshots'.")
            }
        } else {
            normalizedId = nil
        }

        let prompt = try reader.bool("prompt") ?? false
        let promptAccessibility = try reader.bool("promptAccessibility") ?? (prompt && (normalizedId == nil || normalizedId == "accessibility"))
        let promptScreenshots = try reader.bool("promptScreenshots") ?? (prompt && (normalizedId == nil || normalizedId == "screenshots"))
        let openSettings = try reader.bool("openSettings") ?? false
        let skipGranted = try reader.bool("skipGranted") ?? false

        var accessibility = isAccessibilityTrusted(prompt: false)
        var screenRecording = isScreenRecordingGranted(prompt: false)

        if promptAccessibility && !(skipGranted && accessibility) {
            accessibility = isAccessibilityTrusted(prompt: true)
        }
        if promptScreenshots && !(skipGranted && screenRecording) {
            screenRecording = isScreenRecordingGranted(prompt: true)
        }

        var openedSettings = false
        if openSettings {
            let targetPane = normalizedId ?? (!accessibility ? "accessibility" : (!screenRecording ? "screenshots" : nil))
            if let pane = targetPane {
                let urlString = pane == "accessibility"
                    ? "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
                    : "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
                if let url = URL(string: urlString) {
                    openedSettings = MainThread.sync {
                        NSWorkspace.shared.open(url)
                    }
                }
            }
        }

        let screenLocked = isScreenLocked()
        let nextStep: String?
        if !accessibility && !screenRecording {
            nextStep = "Enable 'TBoat Computer Use' in System Settings > Privacy & Security > Accessibility and Screen Recording."
        } else if !accessibility {
            nextStep = "Enable 'TBoat Computer Use' in System Settings > Privacy & Security > Accessibility."
        } else if !screenRecording {
            nextStep = "Enable 'TBoat Computer Use' in System Settings > Privacy & Security > Screen Recording."
        } else {
            nextStep = nil
        }

        return .object([
            "platform": .string("darwin"),
            "helperAppPath": .string(helperBundlePath()),
            "helperBundleId": .string(kHelperEffectiveBundleId),
            "accessibility": .bool(accessibility),
            "screenRecording": .bool(screenRecording),
            "screenLocked": .bool(screenLocked),
            "permissionId": .optionalString(normalizedId),
            "openedSettings": .bool(openedSettings),
            "launchedHelper": .bool(false),
            "permissions": .array([
                .object([
                    "id": .string("accessibility"),
                    "status": .string(accessibility ? "granted" : "not-granted"),
                ]),
                .object([
                    "id": .string("screenshots"),
                    "status": .string(screenRecording ? "granted" : "not-granted"),
                ]),
            ]),
            "nextStep": .optionalString(nextStep),
        ])
    }
}
