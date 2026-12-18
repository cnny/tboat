import CoreGraphics
import Foundation

let kHelperBundleId = "com.tboat.desktop.computer-use"
let kHelperProviderName = "tboat-computer-use-macos"
let kHelperProtocolVersion = 1

var kHelperEffectiveBundleId: String {
    if let bid = Bundle.main.bundleIdentifier?.trimmingCharacters(in: .whitespacesAndNewlines), !bid.isEmpty {
        return bid
    }
    return kHelperBundleId
}

var kHelperProviderVersion: String {
    if let ver = (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String)?
        .trimmingCharacters(in: .whitespacesAndNewlines),
       !ver.isEmpty {
        return ver
    }
    return "1.0.0"
}

enum HelperErrorCode: String, Sendable {
    case appNotFound = "app_not_found"
    case appBlocked = "app_blocked"
    case appLaunchFailed = "app_launch_failed"
    case systemShortcutBlocked = "system_shortcut_blocked"
    case windowNotFound = "window_not_found"
    case windowStale = "window_stale"
    case windowNotFocused = "window_not_focused"
    case backgroundUnavailable = "background_unavailable"
    case elementNotFound = "element_not_found"
    case elementNotClickable = "element_not_clickable"
    case elementNotEnabled = "element_not_enabled"
    case actionNotSupported = "action_not_supported"
    case valueNotSettable = "value_not_settable"
    case invalidArgument = "invalid_argument"
    case actionTimeout = "action_timeout"
    case waitTimeout = "wait_timeout"
    case verificationFailed = "verification_failed"
    case screenshotFailed = "screenshot_failed"
    case accessibilityError = "accessibility_error"
    case permissionDenied = "permission_denied"
    case screenLocked = "screen_locked"
    case unsupportedCapability = "unsupported_capability"
    case providerIncompatible = "provider_incompatible"
}

struct HelperError: Error, Sendable {
    let code: HelperErrorCode
    let message: String

    init(_ code: HelperErrorCode, _ message: String) {
        self.code = code
        self.message = message
    }
}

/// Deterministic JSON representation that preserves explicit `null` fields and avoids NaN/Inf serialization crashes.
enum JSONValue: Sendable {
    case null
    case bool(Bool)
    case int(Int)
    case double(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    static func optionalString(_ value: String?) -> JSONValue {
        value.map { .string($0) } ?? .null
    }

    static func optionalInt(_ value: Int?) -> JSONValue {
        value.map { .int($0) } ?? .null
    }

    static func optionalDouble(_ value: Double?) -> JSONValue {
        guard let v = value, v.isFinite else { return .null }
        return .double(v)
    }

    static func optionalBool(_ value: Bool?) -> JSONValue {
        value.map { .bool($0) } ?? .null
    }

    func toFoundationObject() -> Any {
        switch self {
        case .null:
            return NSNull()
        case .bool(let v):
            return NSNumber(value: v)
        case .int(let v):
            return NSNumber(value: v)
        case .double(let v):
            return v.isFinite ? NSNumber(value: v) : NSNull()
        case .string(let v):
            return v
        case .array(let arr):
            return arr.map { $0.toFoundationObject() }
        case .object(let dict):
            var out: [String: Any] = [:]
            out.reserveCapacity(dict.count)
            for (k, v) in dict {
                out[k] = v.toFoundationObject()
            }
            return out
        }
    }

    func toJSONData(sortedKeys: Bool = false) throws -> Data {
        var opts: JSONSerialization.WritingOptions = [.withoutEscapingSlashes]
        if sortedKeys {
            opts.insert(.sortedKeys)
        }
        return try JSONSerialization.data(withJSONObject: toFoundationObject(), options: opts)
    }

    static func fromAny(_ any: Any?) -> JSONValue {
        guard let any = any, !(any is NSNull) else { return .null }
        if let s = any as? String { return .string(s) }
        if let n = any as? NSNumber {
            if CFGetTypeID(n) == CFBooleanGetTypeID() {
                return .bool(n.boolValue)
            }
            let d = n.doubleValue
            if d.isFinite && d >= Double(Int.min) && d < Double(Int.max), let exact = Int(exactly: d) {
                return .int(exact)
            }
            return .double(d)
        }
        if let arr = any as? [Any] {
            return .array(arr.map { fromAny($0) })
        }
        if let dict = any as? [String: Any] {
            var out: [String: JSONValue] = [:]
            for (k, v) in dict {
                out[k] = fromAny(v)
            }
            return .object(out)
        }
        return .null
    }
}

struct RpcRequest {
    let id: JSONValue
    let method: String
    let params: [String: Any]
    let token: String?
}

enum ScreenshotFormat: String, Sendable {
    case png
    case jpeg
}

struct ObserveParams: Sendable {
    let app: String
    let windowId: Int?
    let windowIndex: Int?
    let restoreWindow: Bool
    let noScreenshot: Bool
    let screenshotFormat: ScreenshotFormat
    let screenshotScale: Double?
    let screenshotMaxEdge: Int?
}

struct ParamReader {
    let dict: [String: Any]

    func string(_ key: String) throws -> String? {
        guard let raw = dict[key], !(raw is NSNull) else { return nil }
        guard let value = raw as? String else {
            throw HelperError(.invalidArgument, "Parameter '\(key)' must be a string.")
        }
        return value
    }

    func requiredString(_ key: String, allowEmpty: Bool = false) throws -> String {
        guard let value = dict[key] as? String else {
            throw HelperError(.invalidArgument, "Missing required string parameter '\(key)'.")
        }
        if !allowEmpty && value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            throw HelperError(.invalidArgument, "Parameter '\(key)' must be a non-empty string.")
        }
        return value
    }

    func bool(_ key: String) throws -> Bool? {
        guard let raw = dict[key], !(raw is NSNull) else { return nil }
        guard let num = raw as? NSNumber, CFGetTypeID(num) == CFBooleanGetTypeID() else {
            throw HelperError(.invalidArgument, "Parameter '\(key)' must be a boolean.")
        }
        return num.boolValue
    }

    func requiredBool(_ key: String) throws -> Bool {
        guard let value = try bool(key) else {
            throw HelperError(.invalidArgument, "Missing required boolean parameter '\(key)'.")
        }
        return value
    }

    func int(_ key: String) throws -> Int? {
        guard let raw = dict[key], !(raw is NSNull) else { return nil }
        guard let num = raw as? NSNumber, CFGetTypeID(num) != CFBooleanGetTypeID() else {
            throw HelperError(.invalidArgument, "Parameter '\(key)' must be an integer.")
        }
        let d = num.doubleValue
        guard d.isFinite, d >= Double(Int.min), d < Double(Int.max), let exact = Int(exactly: d) else {
            throw HelperError(.invalidArgument, "Parameter '\(key)' must be an integer.")
        }
        return exact
    }

    func nonNegativeInt(_ key: String) throws -> Int? {
        guard let value = try int(key) else { return nil }
        guard value >= 0 else {
            throw HelperError(.invalidArgument, "Parameter '\(key)' must be a non-negative integer.")
        }
        return value
    }

    func positiveInt(_ key: String) throws -> Int? {
        guard let value = try int(key) else { return nil }
        guard value > 0 else {
            throw HelperError(.invalidArgument, "Parameter '\(key)' must be a positive integer.")
        }
        return value
    }

    func double(_ key: String) throws -> Double? {
        guard let raw = dict[key], !(raw is NSNull) else { return nil }
        guard let num = raw as? NSNumber, CFGetTypeID(num) != CFBooleanGetTypeID() else {
            throw HelperError(.invalidArgument, "Parameter '\(key)' must be a number.")
        }
        let d = num.doubleValue
        guard d.isFinite else {
            throw HelperError(.invalidArgument, "Parameter '\(key)' must be a finite number.")
        }
        return d
    }

    func parseObserveParams() throws -> ObserveParams {
        let app = try requiredString("app")
        let windowId = try nonNegativeInt("windowId")
        if let rawWid = windowId, CGWindowID(exactly: rawWid) == nil {
            throw HelperError(
                .invalidArgument,
                "Parameter 'windowId' (\(rawWid)) is outside the valid macOS CGWindowID range (0...\(UInt32.max))."
            )
        }
        let windowIndex = try nonNegativeInt("windowIndex")
        if windowId != nil && windowIndex != nil {
            throw HelperError(.invalidArgument, "Specify either 'windowId' or 'windowIndex', not both.")
        }
        let restoreWindow = try (bool("restoreWindow") ?? bool("focus")) ?? false
        let noScreenshot = try bool("noScreenshot") ?? false

        let formatStr = try string("screenshotFormat") ?? "png"
        guard let format = ScreenshotFormat(rawValue: formatStr.lowercased()) else {
            throw HelperError(.invalidArgument, "Invalid 'screenshotFormat': '\(formatStr)'. Expected 'png' or 'jpeg'.")
        }

        let scale = try double("screenshotScale")
        if let s = scale, s <= 0 {
            throw HelperError(.invalidArgument, "Parameter 'screenshotScale' must be > 0.")
        }

        let maxEdge = try positiveInt("screenshotMaxEdge")

        return ObserveParams(
            app: app,
            windowId: windowId,
            windowIndex: windowIndex,
            restoreWindow: restoreWindow,
            noScreenshot: noScreenshot,
            screenshotFormat: format,
            screenshotScale: scale,
            screenshotMaxEdge: maxEdge
        )
    }
}

enum ProtocolResponses {
    static func handshake() -> JSONValue {
        .object([
            "platform": .string("darwin"),
            "provider": .string(kHelperProviderName),
            "providerVersion": .string(kHelperProviderVersion),
            "protocolVersion": .int(kHelperProtocolVersion),
            "supports": .object([
                "apps": .object([
                    "list": .bool(true),
                    "bundleIds": .bool(true),
                    "pids": .bool(true),
                    "launch": .bool(true),
                ]),
                "windows": .object([
                    "list": .bool(true),
                    "targetById": .bool(true),
                    "targetByIndex": .bool(true),
                    "focus": .bool(false),
                    "moveResize": .bool(false),
                ]),
                "observation": .object([
                    "screenshot": .bool(true),
                    "annotatedScreenshot": .bool(false),
                    "elementFrames": .bool(false),
                    "ocr": .bool(false),
                    "disabledState": .bool(true),
                    "treeDiff": .bool(false),
                ]),
                "actions": .object([
                    "click": .bool(true),
                    "typeText": .bool(true),
                    "typeTextElement": .bool(true),
                    "pressKey": .bool(true),
                    "hotkey": .bool(true),
                    "pasteText": .bool(true),
                    "scroll": .bool(true),
                    "drag": .bool(true),
                    "setValue": .bool(true),
                    "performAction": .bool(true),
                ]),
                "surfaces": .object([
                    "menus": .bool(false),
                    "dialogs": .bool(false),
                    "dock": .bool(false),
                    "menubar": .bool(false),
                ]),
                "input": .object([
                    "background": .bool(PrivateAPIs.isBackgroundInputAvailable),
                    "screenCaptureKit": .bool(PrivateAPIs.isScreenCaptureKitAvailable),
                    "remoteAccessibility": .bool(PrivateAPIs.isRemoteAccessibilityAvailable),
                ]),
            ]),
        ])
    }

    static func success(id: JSONValue, result: JSONValue) -> JSONValue {
        .object([
            "id": id,
            "ok": .bool(true),
            "result": result,
        ])
    }

    static func error(id: JSONValue, code: HelperErrorCode, message: String) -> JSONValue {
        .object([
            "id": id,
            "ok": .bool(false),
            "error": .object([
                "code": .string(code.rawValue),
                "message": .string(message),
            ]),
        ])
    }
}
