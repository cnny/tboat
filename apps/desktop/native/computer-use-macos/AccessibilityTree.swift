import AppKit
import ApplicationServices
import CoreGraphics
import Darwin
import Foundation

// MARK: - AXUIElement Helpers

enum AXHelper {
    static func copyAttribute(_ element: AXUIElement, _ attr: String) -> CFTypeRef? {
        var value: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(element, attr as CFString, &value)
        guard err == .success else { return nil }
        return value
    }

    /// Fetches multiple AX attributes in a single Mach IPC round-trip using `AXUIElementCopyMultipleAttributeValues`.
    static func copyMultipleAttributes(
        _ element: AXUIElement,
        _ attrs: [String],
        cfAttrs: CFArray? = nil
    ) -> [String: CFTypeRef] {
        guard !attrs.isEmpty else { return [:] }
        let attrArray: CFArray = cfAttrs ?? (attrs as CFArray)
        var valuesRef: CFArray?
        let err = AXUIElementCopyMultipleAttributeValues(
            element,
            attrArray,
            AXCopyMultipleAttributeOptions(rawValue: 0),
            &valuesRef
        )

        if err == .success, let cfValues = valuesRef {
            let count = min(attrs.count, CFArrayGetCount(cfValues))
            var result: [String: CFTypeRef] = [:]
            result.reserveCapacity(count)
            for i in 0..<count {
                guard let rawPtr = CFArrayGetValueAtIndex(cfValues, i) else { continue }
                let item = Unmanaged<CFTypeRef>.fromOpaque(rawPtr).takeUnretainedValue()
                if CFGetTypeID(item) == AXValueGetTypeID() {
                    let axVal = item as! AXValue
                    if AXValueGetType(axVal) == .axError {
                        continue
                    }
                }
                result[attrs[i]] = item
            }
            return result
        }

        // Abort immediately on fatal/unresponsive errors rather than retrying N individual IPCs.
        if err == .invalidUIElement || err == .cannotComplete || err == .apiDisabled || err == .failure {
            return [:]
        }

        // Fallback only for exotic servers that do not implement CopyMultipleAttributeValues.
        var fallback: [String: CFTypeRef] = [:]
        fallback.reserveCapacity(attrs.count)
        for attr in attrs {
            if let v = copyAttribute(element, attr) {
                fallback[attr] = v
            }
        }
        return fallback
    }

    static func extractString(_ raw: CFTypeRef?) -> String? {
        guard let raw = raw else { return nil }
        if let str = raw as? String {
            return str
        }
        if let url = raw as? URL {
            return url.absoluteString
        }
        if let attrStr = raw as? NSAttributedString {
            return attrStr.string
        }
        if let num = raw as? NSNumber {
            if CFGetTypeID(num) == CFBooleanGetTypeID() {
                return num.boolValue ? "true" : "false"
            }
            return num.stringValue
        }
        return nil
    }

    static func extractBool(_ raw: CFTypeRef?) -> Bool? {
        guard let raw = raw else { return nil }
        if let num = raw as? NSNumber {
            return num.boolValue
        }
        if let b = raw as? Bool {
            return b
        }
        return nil
    }

    static func extractDouble(_ raw: CFTypeRef?) -> Double? {
        guard let raw = raw else { return nil }
        if let num = raw as? NSNumber, CFGetTypeID(num) != CFBooleanGetTypeID() {
            return num.doubleValue
        }
        return nil
    }

    static func extractElement(_ raw: CFTypeRef?) -> AXUIElement? {
        guard let raw = raw else { return nil }
        guard CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
        return (raw as! AXUIElement)
    }

    static func extractElementArray(_ raw: CFTypeRef?) -> [AXUIElement] {
        guard let arr = raw as? [Any] else { return [] }
        var out: [AXUIElement] = []
        out.reserveCapacity(arr.count)
        for item in arr {
            let cf = item as CFTypeRef
            if CFGetTypeID(cf) == AXUIElementGetTypeID() {
                out.append(cf as! AXUIElement)
            }
        }
        return out
    }

    static func extractPoint(_ raw: CFTypeRef?) -> CGPoint? {
        guard let raw = raw, CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
        let axVal = raw as! AXValue
        guard AXValueGetType(axVal) == .cgPoint else { return nil }
        var pt = CGPoint.zero
        return AXValueGetValue(axVal, .cgPoint, &pt) ? pt : nil
    }

    static func extractSize(_ raw: CFTypeRef?) -> CGSize? {
        guard let raw = raw, CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
        let axVal = raw as! AXValue
        guard AXValueGetType(axVal) == .cgSize else { return nil }
        var sz = CGSize.zero
        return AXValueGetValue(axVal, .cgSize, &sz) ? sz : nil
    }

    static func stringAttribute(_ element: AXUIElement, _ attr: String) -> String? {
        extractString(copyAttribute(element, attr))
    }

    static func boolAttribute(_ element: AXUIElement, _ attr: String) -> Bool? {
        extractBool(copyAttribute(element, attr))
    }

    static func doubleAttribute(_ element: AXUIElement, _ attr: String) -> Double? {
        extractDouble(copyAttribute(element, attr))
    }

    static func elementAttribute(_ element: AXUIElement, _ attr: String) -> AXUIElement? {
        extractElement(copyAttribute(element, attr))
    }

    static func elementArrayAttribute(_ element: AXUIElement, _ attr: String) -> [AXUIElement] {
        extractElementArray(copyAttribute(element, attr))
    }

    static func pointAttribute(_ element: AXUIElement, _ attr: String) -> CGPoint? {
        extractPoint(copyAttribute(element, attr))
    }

    static func sizeAttribute(_ element: AXUIElement, _ attr: String) -> CGSize? {
        extractSize(copyAttribute(element, attr))
    }

    static func rangeAttribute(_ element: AXUIElement, _ attr: String) -> CFRange? {
        guard let raw = copyAttribute(element, attr), CFGetTypeID(raw) == AXValueGetTypeID() else {
            return nil
        }
        let axVal = raw as! AXValue
        guard AXValueGetType(axVal) == .cfRange else { return nil }
        var range = CFRange(location: 0, length: 0)
        return AXValueGetValue(axVal, .cfRange, &range) ? range : nil
    }

    static func frame(of element: AXUIElement) -> CGRect? {
        let attrs = copyMultipleAttributes(element, [kAXPositionAttribute, kAXSizeAttribute])
        guard let pos = extractPoint(attrs[kAXPositionAttribute]),
              let sz = extractSize(attrs[kAXSizeAttribute]),
              pos.x.isFinite, pos.y.isFinite, sz.width.isFinite, sz.height.isFinite
        else {
            return nil
        }
        return CGRect(origin: pos, size: sz)
    }

    static func isAttributeSettable(_ element: AXUIElement, _ attr: String) -> Bool {
        var settable: DarwinBoolean = false
        let err = AXUIElementIsAttributeSettable(element, attr as CFString, &settable)
        return err == .success && settable.boolValue
    }

    static func attributeNames(_ element: AXUIElement) -> [String] {
        var names: CFArray?
        let err = AXUIElementCopyAttributeNames(element, &names)
        guard err == .success, let arr = names as? [String] else { return [] }
        return arr
    }

    static func actionNames(_ element: AXUIElement) -> [String] {
        var names: CFArray?
        let err = AXUIElementCopyActionNames(element, &names)
        guard err == .success, let arr = names as? [String] else { return [] }
        return arr
    }

    static func elementAtPosition(appElement: AXUIElement, screenPoint: CGPoint) -> AXUIElement? {
        var hit: AXUIElement?
        let err = AXUIElementCopyElementAtPosition(appElement, Float(screenPoint.x), Float(screenPoint.y), &hit)
        guard err == .success else { return nil }
        return hit
    }

    static func formatSecondaryActionDisplayName(_ axAction: String) -> String {
        if axAction.hasPrefix("Name:") {
            let trimmed = String(axAction.dropFirst("Name:".count)).trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { return trimmed }
        }
        if axAction.hasPrefix("AX") {
            let body = String(axAction.dropFirst(2))
            var out = ""
            for (idx, ch) in body.enumerated() {
                if idx > 0 && ch.isUppercase {
                    out.append(" ")
                }
                out.append(ch)
            }
            return out
        }
        return axAction
    }
}

// MARK: - Stable Element Indexing (LRU + Bounded Retention)

struct AXElementBox: Hashable {
    let element: AXUIElement

    func hash(into hasher: inout Hasher) {
        hasher.combine(CFHash(element))
    }

    static func == (lhs: AXElementBox, rhs: AXElementBox) -> Bool {
        CFEqual(lhs.element, rhs.element)
    }
}

enum WindowIdentifierKey: Hashable {
    case windowId(CGWindowID)
    case axElement(AXElementBox)
    case fallbackIndex(Int)
}

struct WindowCacheKey: Hashable {
    let pid: pid_t
    let identifier: WindowIdentifierKey
}

final class WindowElementTable {
    private static let maxEntriesPerWindow = 6000
    private static let maxStaleGenerations: UInt64 = 5

    private var elementToIndex: [AXElementBox: Int] = [:]
    private var indexToElement: [Int: AXUIElement] = [:]
    private var indexLastGeneration: [Int: UInt64] = [:]
    private var nextIndex: Int = 1
    private var currentGeneration: UInt64 = 0
    var lastAccessedAt: CFAbsoluteTime = CFAbsoluteTimeGetCurrent()

    func touch() {
        lastAccessedAt = CFAbsoluteTimeGetCurrent()
    }

    func beginFullSnapshot() {
        touch()
        currentGeneration &+= 1
    }

    func endFullSnapshot() {
        guard currentGeneration > Self.maxStaleGenerations else {
            trimIfOversized()
            return
        }
        let cutoff = currentGeneration - Self.maxStaleGenerations
        var staleIndexes: [Int] = []
        for (idx, gen) in indexLastGeneration where gen < cutoff {
            staleIndexes.append(idx)
        }
        for idx in staleIndexes {
            remove(index: idx)
        }
        trimIfOversized()
    }

    func index(for element: AXUIElement) -> Int {
        touch()
        let box = AXElementBox(element: element)
        if let existing = elementToIndex[box] {
            indexLastGeneration[existing] = currentGeneration
            return existing
        }
        let assigned = nextIndex
        nextIndex += 1
        elementToIndex[box] = assigned
        indexToElement[assigned] = element
        indexLastGeneration[assigned] = currentGeneration
        return assigned
    }

    func existingIndex(for element: AXUIElement) -> Int? {
        touch()
        return elementToIndex[AXElementBox(element: element)]
    }

    func element(for index: Int) -> AXUIElement? {
        touch()
        return indexToElement[index]
    }

    func remove(index: Int) {
        if let el = indexToElement.removeValue(forKey: index) {
            elementToIndex.removeValue(forKey: AXElementBox(element: el))
        }
        indexLastGeneration.removeValue(forKey: index)
    }

    private func trimIfOversized() {
        guard indexToElement.count > Self.maxEntriesPerWindow else { return }
        let excess = indexToElement.count - Self.maxEntriesPerWindow
        let oldest = indexLastGeneration.sorted { lhs, rhs in
            if lhs.value != rhs.value { return lhs.value < rhs.value }
            return lhs.key < rhs.key
        }
        for entry in oldest.prefix(excess) {
            remove(index: entry.key)
        }
    }
}

private final class LaunchResultBox: @unchecked Sendable {
    private let lock = NSLock()
    private var app: NSRunningApplication?
    private var error: Error?

    func set(app: NSRunningApplication?, error: Error?) {
        lock.lock()
        self.app = app
        self.error = error
        lock.unlock()
    }

    func get() -> (app: NSRunningApplication?, error: Error?) {
        lock.lock()
        defer { lock.unlock() }
        return (app, error)
    }
}

// MARK: - Models

struct AppInfoModel {
    let name: String
    let bundleId: String?
    let pid: pid_t
    let accessory: Bool

    func toListJSON() -> JSONValue {
        var obj: [String: JSONValue] = [
            "name": .string(name),
            "bundleId": .optionalString(bundleId),
            "pid": .int(Int(pid)),
            "isRunning": .bool(true),
            "lastUsedAt": .null,
            "useCount": .null,
        ]
        if accessory {
            obj["accessory"] = .bool(true)
        }
        return .object(obj)
    }

    func toSnapshotJSON() -> JSONValue {
        .object([
            "name": .string(name),
            "bundleId": .optionalString(bundleId),
            "pid": .int(Int(pid)),
        ])
    }
}

struct WindowInfoModel {
    let index: Int
    let app: AppInfoModel
    let id: CGWindowID?
    let title: String
    let frame: CGRect
    let hasPosition: Bool
    let isMinimized: Bool?
    let isOffscreen: Bool?
    let screenIndex: Int?
    let axElement: AXUIElement?

    func toListJSON() -> JSONValue {
        .object([
            "index": .int(index),
            "app": app.toListJSON(),
            "id": .optionalInt(id.map { Int($0) }),
            "title": .string(title),
            "x": hasPosition ? .double(Double(frame.origin.x)) : .null,
            "y": hasPosition ? .double(Double(frame.origin.y)) : .null,
            "width": .double(Double(max(0, frame.size.width))),
            "height": .double(Double(max(0, frame.size.height))),
            "isMinimized": .optionalBool(isMinimized),
            "isOffscreen": .optionalBool(isOffscreen),
            "screenIndex": .optionalInt(screenIndex),
            "platform": .string("darwin"),
        ])
    }

    func toSnapshotJSON() -> JSONValue {
        .object([
            "title": .string(title),
            "id": .optionalInt(id.map { Int($0) }),
            "index": .int(index),
            "x": hasPosition ? .double(Double(frame.origin.x)) : .null,
            "y": hasPosition ? .double(Double(frame.origin.y)) : .null,
            "width": .double(Double(max(0, frame.size.width))),
            "height": .double(Double(max(0, frame.size.height))),
            "isMinimized": .optionalBool(isMinimized),
            "isOffscreen": .optionalBool(isOffscreen),
            "screenIndex": .optionalInt(screenIndex),
        ])
    }
}

struct SnapshotBuildResult {
    let snapshotId: String
    let app: AppInfoModel
    let window: WindowInfoModel
    let treeText: String
    let elementCount: Int
    let focusedElementId: Int?
    let disabledElementIndexes: [Int]
    let rootElementIndex: Int?
    let truncated: Bool
    let maxDepthReached: Bool

    func toSnapshotJSON() -> JSONValue {
        var obj: [String: JSONValue] = [
            "id": .string(snapshotId),
            "app": app.toSnapshotJSON(),
            "window": window.toSnapshotJSON(),
            "coordinateSpace": .string("window"),
            "treeText": .string(treeText),
            "elementCount": .int(elementCount),
            "focusedElementId": .optionalInt(focusedElementId),
            "disabledElementIndexes": .array(disabledElementIndexes.map { .int($0) }),
            "truncation": .object([
                "truncated": .bool(truncated),
                "maxNodes": .int(AccessibilityTreeEngine.maxNodes),
                "maxDepth": .int(AccessibilityTreeEngine.maxDepth),
                "maxDepthReached": .bool(maxDepthReached),
            ]),
        ]
        if let rootIdx = rootElementIndex {
            obj["rootElementIndex"] = .int(rootIdx)
        }
        return .object(obj)
    }
}

// MARK: - Accessibility Tree Engine

final class AccessibilityTreeEngine {
    static let maxNodes = 1200
    static let maxDepth = 64
    private static let maxCachedWindowTables = 64
    private static let negativeRemoteCacheTTLSeconds: TimeInterval = 30.0
    private static let manualAccessibilityCooldownSeconds: TimeInterval = 30.0

    private static let chromiumBundlePrefixes = [
        "com.google.chrome",
        "com.microsoft.edgemac",
        "com.brave.browser",
        "com.operasoftware.opera",
        "com.vivaldi.vivaldi",
    ]

    private static let browserExactBundleIds: Set<String> = [
        "com.apple.safari",
        "org.mozilla.firefox",
        "company.thebrowser.browser",
        "app.zen-browser.zen",
    ]

    private static let tabStripParentRoles: Set<String> = [
        "AXTabGroup",
        "AXToolbar",
        "AXGroup",
        "AXWindow",
    ]

    private static let nodeAttributeKeys: [String] = [
        kAXRoleAttribute,
        kAXSubroleAttribute,
        kAXRoleDescriptionAttribute,
        kAXTitleAttribute,
        kAXDescriptionAttribute,
        kAXPlaceholderValueAttribute,
        kAXURLAttribute,
        kAXEnabledAttribute,
        kAXSelectedAttribute,
        kAXExpandedAttribute,
        kAXDisclosingAttribute,
        kAXValueAttribute,
        kAXChildrenAttribute,
        "AXDOMIdentifier",
    ]

    private static let tabChildAttributeKeys: [String] = [
        kAXRoleAttribute,
        kAXSubroleAttribute,
        kAXRoleDescriptionAttribute,
        kAXSelectedAttribute,
        kAXValueAttribute,
    ]

    private static let windowSummaryAttributeKeys: [String] = [
        kAXTitleAttribute,
        kAXPositionAttribute,
        kAXSizeAttribute,
        kAXMinimizedAttribute,
    ]

    private struct NegativeRemoteCacheEntry {
        let cgIdSet: Set<CGWindowID>
        var unresolvable: Set<CGWindowID>
        let cachedAt: Date
    }

    private var manualAccessibilityRequests: [pid_t: Date] = [:]
    private var elementTables: [WindowCacheKey: WindowElementTable] = [:]
    private var lastTreeTextByWindow: [WindowCacheKey: String] = [:]
    private var remoteWindowCache: [pid_t: [CGWindowID: AXUIElement]] = [:]
    private var unresolvableRemoteWidsByPid: [pid_t: NegativeRemoteCacheEntry] = [:]
    private var seenWindowIdsByPid: [pid_t: Set<CGWindowID>] = [:]
    private var lastPidPruneAt: CFAbsoluteTime = 0

    // MARK: - Terminated PID & Cache Maintenance

    private func isPidAlive(_ pid: pid_t) -> Bool {
        if kill(pid, 0) == 0 {
            return true
        }
        return errno != ESRCH
    }

    private func pruneTerminatedPidsIfNeeded(force: Bool = false) {
        let now = CFAbsoluteTimeGetCurrent()
        if !force && (now - lastPidPruneAt) < 5.0 {
            return
        }
        lastPidPruneAt = now

        var knownPids = Set<pid_t>()
        for pid in manualAccessibilityRequests.keys { knownPids.insert(pid) }
        for pid in remoteWindowCache.keys { knownPids.insert(pid) }
        for pid in unresolvableRemoteWidsByPid.keys { knownPids.insert(pid) }
        for pid in seenWindowIdsByPid.keys { knownPids.insert(pid) }
        for key in elementTables.keys { knownPids.insert(key.pid) }
        for key in lastTreeTextByWindow.keys { knownPids.insert(key.pid) }

        let deadPids = knownPids.filter { !isPidAlive($0) }
        guard !deadPids.isEmpty else { return }

        for pid in deadPids {
            manualAccessibilityRequests.removeValue(forKey: pid)
            remoteWindowCache.removeValue(forKey: pid)
            unresolvableRemoteWidsByPid.removeValue(forKey: pid)
            seenWindowIdsByPid.removeValue(forKey: pid)
        }
        let deadSet = Set(deadPids)
        elementTables = elementTables.filter { !deadSet.contains($0.key.pid) }
        lastTreeTextByWindow = lastTreeTextByWindow.filter { !deadSet.contains($0.key.pid) }
    }

    // MARK: - App Listing, Resolution & Launching

    func listApps() -> JSONValue {
        pruneTerminatedPidsIfNeeded()
        let onScreenPids = onScreenWindowOwnerPids()
        let selfPid = getpid()

        var models: [AppInfoModel] = MainThread.sync {
            var out: [AppInfoModel] = []
            for app in NSWorkspace.shared.runningApplications {
                if app.isTerminated || app.processIdentifier == selfPid {
                    continue
                }
                let policy = app.activationPolicy
                let isAccessory = (policy == .accessory)
                if policy == .prohibited {
                    continue
                }
                if isAccessory && !onScreenPids.contains(app.processIdentifier) {
                    continue
                }
                let name = app.localizedName ?? app.bundleIdentifier ?? "pid:\(app.processIdentifier)"
                out.append(AppInfoModel(
                    name: name,
                    bundleId: app.bundleIdentifier,
                    pid: app.processIdentifier,
                    accessory: isAccessory
                ))
            }
            return out
        }
        models.sort { a, b in
            a.name.localizedCaseInsensitiveCompare(b.name) == .orderedAscending
        }

        return .object([
            "apps": .array(models.map { $0.toListJSON() }),
        ])
    }

    func resolveRunningApp(_ query: String) throws -> NSRunningApplication {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw HelperError(.invalidArgument, "Parameter 'app' must be a non-empty string.")
        }

        try Security.assertAppQueryAllowed(trimmed)

        let selfPid = getpid()
        if trimmed.lowercased().hasPrefix("pid:") {
            let pidPart = String(trimmed.dropFirst(4)).trimmingCharacters(in: .whitespaces)
            guard let pid = Int32(pidPart), pid > 0 else {
                throw HelperError(.invalidArgument, "Invalid PID specifier '\(trimmed)'.")
            }
            let foundApp: NSRunningApplication? = MainThread.sync {
                guard let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated else {
                    return nil
                }
                return app
            }
            guard let app = foundApp else {
                throw HelperError(.appNotFound, "No running application with pid \(pid).")
            }
            try Security.assertAppAllowed(app)
            return app
        }

        let candidates: [NSRunningApplication] = MainThread.sync {
            NSWorkspace.shared.runningApplications.filter {
                !$0.isTerminated && $0.processIdentifier != selfPid && $0.activationPolicy != .prohibited
            }
        }
        let lower = trimmed.lowercased()

        // 1. Exact bundleId match
        if let exactBundle = candidates.first(where: { $0.bundleIdentifier?.lowercased() == lower }) {
            try Security.assertAppAllowed(exactBundle)
            return exactBundle
        }

        // 2. Exact localizedName match (prefer .regular)
        let exactNames = candidates.filter { $0.localizedName?.lowercased() == lower }
        if let exact = exactNames.first(where: { $0.activationPolicy == .regular }) ?? exactNames.first {
            try Security.assertAppAllowed(exact)
            return exact
        }

        // 3. Prefix/substring match
        let partial = candidates.filter {
            ($0.bundleIdentifier?.lowercased().contains(lower) ?? false) ||
            ($0.localizedName?.lowercased().contains(lower) ?? false)
        }
        if let best = partial.first(where: { $0.activationPolicy == .regular }) ?? partial.first {
            try Security.assertAppAllowed(best)
            return best
        }

        throw HelperError(.appNotFound, "Application '\(trimmed)' is not running.")
    }

    func launchApp(query: String, activate: Bool) throws -> JSONValue {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw HelperError(.invalidArgument, "Parameter 'app' must be a non-empty string.")
        }
        try Security.assertAppQueryAllowed(trimmed)

        // Check if already running (re-throw .appBlocked if blocked!)
        do {
            let running = try resolveRunningApp(trimmed)
            try Security.assertAppAllowed(running)
            if activate {
                activateApplication(running)
            }
            let model = appModel(from: running)
            return .object([
                "app": model.toListJSON(),
                "launched": .bool(false),
                "delivery": .string(activate ? "foreground" : "background"),
            ])
        } catch let err as HelperError where err.code == .appBlocked {
            throw err
        } catch {
            // Not currently running; proceed to launch.
        }

        guard let appURL = resolveApplicationURL(query: trimmed) else {
            throw HelperError(.appLaunchFailed, "Could not locate application '\(trimmed)' on this Mac.")
        }

        let bundle = Bundle(url: appURL)
        let resolvedBundleId = bundle?.bundleIdentifier
        let bundleName = bundle?.object(forInfoDictionaryKey: "CFBundleName") as? String
        let displayName = bundle?.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String
        let filename = appURL.deletingPathExtension().lastPathComponent
        try Security.assertAppBundleAllowed(
            query: trimmed,
            bundleId: resolvedBundleId,
            bundleName: bundleName,
            displayName: displayName,
            filename: filename
        )

        let sem = DispatchSemaphore(value: 0)
        let box = LaunchResultBox()

        DispatchQueue.main.async {
            let config = NSWorkspace.OpenConfiguration()
            config.activates = activate
            config.hides = false
            config.addsToRecentItems = false

            NSWorkspace.shared.openApplication(at: appURL, configuration: config) { app, err in
                box.set(app: app, error: err)
                sem.signal()
            }
        }

        let waitResult = sem.wait(timeout: .now() + 10.0)
        if waitResult == .timedOut {
            throw HelperError(.appLaunchFailed, "Timed out launching application '\(trimmed)'.")
        }
        let outcome = box.get()
        if let err = outcome.error {
            throw HelperError(.appLaunchFailed, "Failed to launch '\(trimmed)': \(err.localizedDescription)")
        }
        guard let app = outcome.app else {
            throw HelperError(.appLaunchFailed, "Application '\(trimmed)' did not return a running instance.")
        }

        try Security.assertAppAllowed(app)
        let model = appModel(from: app)
        return .object([
            "app": model.toListJSON(),
            "launched": .bool(true),
            "delivery": .string(activate ? "foreground" : "background"),
        ])
    }

    private func resolveApplicationURL(query: String) -> URL? {
        if let url: URL = MainThread.sync({ NSWorkspace.shared.urlForApplication(withBundleIdentifier: query) }) {
            return url
        }
        if query.hasPrefix("/") {
            let url = URL(fileURLWithPath: query)
            if FileManager.default.fileExists(atPath: url.path) {
                return url
            }
        }
        let searchDirs = [
            "/Applications",
            "/System/Applications",
            "/System/Applications/Utilities",
            "\(NSHomeDirectory())/Applications",
        ]
        let lowerTarget = query.lowercased().hasSuffix(".app") ? query.lowercased() : "\(query.lowercased()).app"
        for dir in searchDirs {
            guard let items = try? FileManager.default.contentsOfDirectory(atPath: dir) else { continue }
            for item in items where item.lowercased() == lowerTarget {
                return URL(fileURLWithPath: dir).appendingPathComponent(item)
            }
        }
        return nil
    }

    func appModel(from app: NSRunningApplication) -> AppInfoModel {
        AppInfoModel(
            name: app.localizedName ?? app.bundleIdentifier ?? "pid:\(app.processIdentifier)",
            bundleId: app.bundleIdentifier,
            pid: app.processIdentifier,
            accessory: app.activationPolicy == .accessory
        )
    }

    func activateApplication(_ app: NSRunningApplication) {
        MainThread.sync {
            if #available(macOS 14.0, *) {
                _ = app.activate()
            } else {
                _ = app.activate(options: NSApplication.ActivationOptions(rawValue: 1 << 1))
            }
        }
    }

    // MARK: - Dynamic Web Accessibility Activation (AXManualAccessibility Capability Probe)

    func ensureWebAccessibilityEnabled(for app: NSRunningApplication, appElement: AXUIElement) {
        let pid = app.processIdentifier
        let now = Date()
        if let last = manualAccessibilityRequests[pid],
           now.timeIntervalSince(last) < Self.manualAccessibilityCooldownSeconds {
            return
        }

        let isInitial = (manualAccessibilityRequests[pid] == nil)
        let manualAttr = "AXManualAccessibility" as CFString
        let enhancedAttr = "AXEnhancedUserInterface" as CFString

        var settable: DarwinBoolean = false
        if AXUIElementIsAttributeSettable(appElement, manualAttr, &settable) == .success && settable.boolValue {
            if AXHelper.boolAttribute(appElement, manualAttr as String) == true {
                manualAccessibilityRequests[pid] = now
                return
            }
            if AXUIElementSetAttributeValue(appElement, manualAttr, kCFBooleanTrue) == .success {
                manualAccessibilityRequests[pid] = now
                if isInitial {
                    pollForWebAreaReady(in: appElement, timeoutSeconds: 0.25)
                }
            }
            return
        }

        // Fallback to AXEnhancedUserInterface only for Gecko/Electron apps where AXManualAccessibility is not settable.
        guard isGeckoOrElectronBundle(app) else { return }

        if AXHelper.boolAttribute(appElement, enhancedAttr as String) == true {
            manualAccessibilityRequests[pid] = now
            return
        }
        var enhSettable: DarwinBoolean = false
        if AXUIElementIsAttributeSettable(appElement, enhancedAttr, &enhSettable) == .success && enhSettable.boolValue {
            if AXUIElementSetAttributeValue(appElement, enhancedAttr, kCFBooleanTrue) == .success {
                manualAccessibilityRequests[pid] = now
                if isInitial {
                    pollForWebAreaReady(in: appElement, timeoutSeconds: 0.25)
                }
            }
        }
    }

    private func pollForWebAreaReady(in appElement: AXUIElement, timeoutSeconds: Double) {
        let deadline = CFAbsoluteTimeGetCurrent() + timeoutSeconds
        while CFAbsoluteTimeGetCurrent() < deadline {
            if hasPopulatedWebArea(in: appElement) {
                return
            }
            usleep(25_000)
        }
    }

    private func hasPopulatedWebArea(in appElement: AXUIElement) -> Bool {
        guard let rootWin = AXHelper.elementAttribute(appElement, kAXFocusedWindowAttribute)
                ?? AXHelper.elementArrayAttribute(appElement, kAXWindowsAttribute).first
        else {
            return false
        }
        var queue: [(AXUIElement, Int)] = [(rootWin, 0)]
        var visited = 0
        while !queue.isEmpty && visited < 40 {
            let (node, depth) = queue.removeFirst()
            visited += 1
            let attrs = AXHelper.copyMultipleAttributes(node, [kAXRoleAttribute, kAXChildrenAttribute])
            let role = AXHelper.extractString(attrs[kAXRoleAttribute]) ?? ""
            let children = AXHelper.extractElementArray(attrs[kAXChildrenAttribute])
            if role == "AXWebArea" && !children.isEmpty {
                return true
            }
            if depth < 6 {
                for child in children.prefix(8) {
                    queue.append((child, depth + 1))
                }
            }
        }
        return false
    }

    private func isGeckoOrElectronBundle(_ app: NSRunningApplication) -> Bool {
        guard let bundleURL = app.bundleURL else { return false }
        let xulPath = bundleURL.appendingPathComponent("Contents/MacOS/XUL").path
        if FileManager.default.fileExists(atPath: xulPath) {
            return true
        }
        let electronFrameworkPath = bundleURL.appendingPathComponent("Contents/Frameworks/Electron Framework.framework").path
        return FileManager.default.fileExists(atPath: electronFrameworkPath)
    }

    private func isRecognizedBrowser(_ bundleId: String?) -> Bool {
        guard let bid = bundleId?.lowercased() else { return false }
        if Self.browserExactBundleIds.contains(bid) {
            return true
        }
        for prefix in Self.chromiumBundlePrefixes where bid.hasPrefix(prefix) {
            return true
        }
        return false
    }

    // MARK: - Window Discovery

    private struct CGWindowEntry {
        let id: CGWindowID
        let title: String
        let bounds: CGRect
        let isOnscreen: Bool
        let layer: Int
    }

    private func onScreenWindowOwnerPids() -> Set<pid_t> {
        guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
            return []
        }
        var pids = Set<pid_t>()
        for info in list {
            let layer = (info[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
            if layer != 0 { continue }
            if let pid = (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value {
                pids.insert(pid)
            }
        }
        return pids
    }

    private func cgWindows(for pid: pid_t) -> [CGWindowEntry] {
        let onScreenList = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]) ?? []
        var onScreenIds = Set<CGWindowID>()
        for info in onScreenList {
            if let wid = (info[kCGWindowNumber as String] as? NSNumber)?.uint32Value {
                onScreenIds.insert(wid)
            }
        }

        guard let allList = CGWindowListCopyWindowInfo([.excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
            return []
        }

        // macOS redacts kCGWindowSharingState to 0 for other processes' windows when Screen Recording
        // permission is not granted. Only filter by sharingState != 0 when Screen Recording is granted
        // and the WindowServer is reporting non-zero sharing states for other processes' normal windows.
        let selfPid = getpid()
        let filterBySharingState = Permissions.isScreenRecordingGranted(prompt: false) && allList.contains { info in
            let layer = (info[kCGWindowLayer as String] as? NSNumber)?.intValue ?? -1
            let ownerPid = (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? 0
            let sharing = (info[kCGWindowSharingState as String] as? NSNumber)?.intValue ?? 0
            return layer == 0 && ownerPid != selfPid && sharing != 0
        }

        var entries: [CGWindowEntry] = []
        for info in allList {
            guard let ownerPid = (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
                  ownerPid == pid,
                  let wid = (info[kCGWindowNumber as String] as? NSNumber)?.uint32Value
            else {
                continue
            }
            let layer = (info[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
            if layer != 0 {
                continue
            }
            let alpha = (info[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
            if alpha <= 0 {
                continue
            }
            if filterBySharingState {
                let sharingState = (info[kCGWindowSharingState as String] as? NSNumber)?.intValue ?? 1
                if sharingState == 0 {
                    continue
                }
            }
            let boundsDict = info[kCGWindowBounds as String] as? NSDictionary
            var rect = CGRect.zero
            if let bd = boundsDict {
                CGRectMakeWithDictionaryRepresentation(bd, &rect)
            }
            if rect.width < 48 || rect.height < 48 {
                continue
            }
            let title = (info[kCGWindowName as String] as? String) ?? ""
            entries.append(CGWindowEntry(
                id: wid,
                title: title,
                bounds: rect,
                isOnscreen: onScreenIds.contains(wid),
                layer: layer
            ))
        }
        return entries
    }

    /// Lightweight CoreGraphics-only window signature used for before/after change detection
    /// without invoking `discoverWindows` or remote AX token scans.
    func fastWindowListSignature(for pid: pid_t) -> String {
        let entries = cgWindows(for: pid)
        return entries.map {
            "\($0.id):\($0.title):\($0.isOnscreen):\(Int($0.bounds.width))x\(Int($0.bounds.height))"
        }.joined(separator: "|")
    }

    func discoverWindows(for app: NSRunningApplication) throws -> [WindowInfoModel] {
        guard Permissions.isAccessibilityTrusted(prompt: false) else {
            throw HelperError(
                .permissionDenied,
                "Accessibility permission is required. Enable 'TBoat Computer Use' in System Settings > Privacy & Security > Accessibility."
            )
        }

        pruneTerminatedPidsIfNeeded()

        let pid = app.processIdentifier
        let appElement = AXUIElementCreateApplication(pid)
        ensureWebAccessibilityEnabled(for: app, appElement: appElement)

        let cgEntries = cgWindows(for: pid)
        var cgById: [CGWindowID: CGWindowEntry] = [:]
        var cgIdSet = Set<CGWindowID>()
        for entry in cgEntries {
            cgById[entry.id] = entry
            cgIdSet.insert(entry.id)
        }

        // Collect AXWindows (+ AXFocusedWindow / AXMainWindow fallback) in a single batched IPC.
        let appWinAttrs = AXHelper.copyMultipleAttributes(
            appElement,
            [kAXWindowsAttribute, kAXFocusedWindowAttribute, kAXMainWindowAttribute]
        )
        var axWindows = AXHelper.extractElementArray(appWinAttrs[kAXWindowsAttribute])
        if let focused = AXHelper.extractElement(appWinAttrs[kAXFocusedWindowAttribute]) {
            if !axWindows.contains(where: { CFEqual($0, focused) }) {
                axWindows.insert(focused, at: 0)
            }
        }
        if let main = AXHelper.extractElement(appWinAttrs[kAXMainWindowAttribute]) {
            if !axWindows.contains(where: { CFEqual($0, main) }) {
                axWindows.append(main)
            }
        }

        var axByWid: [CGWindowID: AXUIElement] = [:]
        for win in axWindows {
            if let wid = PrivateAPIs.windowID(for: win) {
                axByWid[wid] = win
            }
        }

        // Multi-Space remote AX discovery for CG windows missing from AXWindows (with negative cache).
        let candidateWids = cgEntries.map { $0.id }
        let validSpaceWids = WindowSpaces.windowsInAnySpace(candidateWids)

        let now = Date()
        var activeNegativeSet = Set<CGWindowID>()
        if let negEntry = unresolvableRemoteWidsByPid[pid] {
            if negEntry.cgIdSet == cgIdSet && now.timeIntervalSince(negEntry.cachedAt) < Self.negativeRemoteCacheTTLSeconds {
                activeNegativeSet = negEntry.unresolvable
            } else {
                unresolvableRemoteWidsByPid.removeValue(forKey: pid)
            }
        }

        var missingWids = Set<CGWindowID>()
        for wid in validSpaceWids where axByWid[wid] == nil {
            if let cached = remoteWindowCache[pid]?[wid],
               AXHelper.stringAttribute(cached, kAXRoleAttribute) == kAXWindowRole {
                axByWid[wid] = cached
            } else if !activeNegativeSet.contains(wid) {
                missingWids.insert(wid)
            }
        }

        if !missingWids.isEmpty {
            let discovered = RemoteAccessibilityWindows.findWindows(pid: pid, wantedWindowIDs: missingWids)
            if !discovered.isEmpty {
                var pidCache = remoteWindowCache[pid] ?? [:]
                for (wid, el) in discovered {
                    axByWid[wid] = el
                    pidCache[wid] = el
                }
                remoteWindowCache[pid] = pidCache
            }
            let newlyUnresolved = missingWids.subtracting(discovered.keys)
            if !newlyUnresolved.isEmpty {
                var combined = activeNegativeSet
                combined.formUnion(newlyUnresolved)
                unresolvableRemoteWidsByPid[pid] = NegativeRemoteCacheEntry(
                    cgIdSet: cgIdSet,
                    unresolvable: combined,
                    cachedAt: now
                )
            }
        }

        let model = appModel(from: app)
        var results: [WindowInfoModel] = []
        var usedWids = Set<CGWindowID>()
        let summaryCFAttrs = Self.windowSummaryAttributeKeys as CFArray

        // Emit windows in AX order first (matches front-to-back focus order)
        for win in axWindows {
            let wid = PrivateAPIs.windowID(for: win)
            if let wid = wid {
                if usedWids.contains(wid) { continue }
                usedWids.insert(wid)
            }
            let cg = wid.flatMap { cgById[$0] }
            let attrs = AXHelper.copyMultipleAttributes(win, Self.windowSummaryAttributeKeys, cfAttrs: summaryCFAttrs)
            let axTitle = AXHelper.extractString(attrs[kAXTitleAttribute]) ?? ""
            let title = !axTitle.isEmpty ? axTitle : (cg?.title ?? "")

            let axFrame: CGRect?
            if let pos = AXHelper.extractPoint(attrs[kAXPositionAttribute]),
               let sz = AXHelper.extractSize(attrs[kAXSizeAttribute]),
               pos.x.isFinite, pos.y.isFinite, sz.width.isFinite, sz.height.isFinite {
                axFrame = CGRect(origin: pos, size: sz)
            } else {
                axFrame = nil
            }
            let frame = axFrame ?? cg?.bounds ?? .zero
            let hasPos = axFrame != nil || cg != nil
            let isMin = AXHelper.extractBool(attrs[kAXMinimizedAttribute])
            let isOffscreen: Bool? = cg.map { !$0.isOnscreen } ?? (isMin == true ? true : nil)
            let scrIdx = hasPos ? DisplayGeometry.screenIndex(for: frame) : nil

            results.append(WindowInfoModel(
                index: results.count,
                app: model,
                id: wid,
                title: title,
                frame: frame,
                hasPosition: hasPos,
                isMinimized: isMin,
                isOffscreen: isOffscreen,
                screenIndex: scrIdx,
                axElement: win
            ))
        }

        // Append remaining CG windows (including multi-Space windows discovered via remote tokens or CG-only windows)
        for entry in cgEntries where !usedWids.contains(entry.id) {
            if !validSpaceWids.contains(entry.id) && axByWid[entry.id] == nil {
                continue
            }
            usedWids.insert(entry.id)
            let axWin = axByWid[entry.id]
            let attrs = axWin.map { AXHelper.copyMultipleAttributes($0, Self.windowSummaryAttributeKeys, cfAttrs: summaryCFAttrs) } ?? [:]
            let axTitle = AXHelper.extractString(attrs[kAXTitleAttribute]) ?? ""
            let title = !axTitle.isEmpty ? axTitle : entry.title
            let isMin = AXHelper.extractBool(attrs[kAXMinimizedAttribute])

            let axFrame: CGRect?
            if let pos = AXHelper.extractPoint(attrs[kAXPositionAttribute]),
               let sz = AXHelper.extractSize(attrs[kAXSizeAttribute]),
               pos.x.isFinite, pos.y.isFinite, sz.width.isFinite, sz.height.isFinite {
                axFrame = CGRect(origin: pos, size: sz)
            } else {
                axFrame = nil
            }
            let frame = axFrame ?? entry.bounds

            results.append(WindowInfoModel(
                index: results.count,
                app: model,
                id: entry.id,
                title: title,
                frame: frame,
                hasPosition: true,
                isMinimized: isMin,
                isOffscreen: !entry.isOnscreen,
                screenIndex: DisplayGeometry.screenIndex(for: frame),
                axElement: axWin
            ))
        }

        // Track seen window IDs so stale window IDs report `window_stale`
        var seen = seenWindowIdsByPid[pid] ?? Set<CGWindowID>()
        for w in results {
            if let wid = w.id {
                seen.insert(wid)
            }
        }
        seenWindowIdsByPid[pid] = seen

        return results
    }

    func listWindows(appQuery: String) throws -> JSONValue {
        let app = try resolveRunningApp(appQuery)
        let windows = try discoverWindows(for: app)
        return .object([
            "app": appModel(from: app).toListJSON(),
            "windows": .array(windows.map { $0.toListJSON() }),
        ])
    }

    func resolveWindow(
        for app: NSRunningApplication,
        windowId: Int?,
        windowIndex: Int?
    ) throws -> WindowInfoModel {
        let targetWid: CGWindowID?
        if let targetId = windowId {
            guard let wid = CGWindowID(exactly: targetId) else {
                throw HelperError(
                    .invalidArgument,
                    "Parameter 'windowId' (\(targetId)) is outside the valid macOS CGWindowID range (0...\(UInt32.max))."
                )
            }
            targetWid = wid
        } else {
            targetWid = nil
        }

        let windows = try discoverWindows(for: app)

        if let wid = targetWid, let targetId = windowId {
            if let match = windows.first(where: { $0.id == wid }) {
                return match
            }
            if seenWindowIdsByPid[app.processIdentifier]?.contains(wid) == true {
                throw HelperError(.windowStale, "Window id \(targetId) is no longer present for '\(app.localizedName ?? "")'.")
            }
            throw HelperError(.windowNotFound, "Window id \(targetId) not found for '\(app.localizedName ?? "")'.")
        }

        if let targetIdx = windowIndex {
            guard targetIdx >= 0 && targetIdx < windows.count else {
                throw HelperError(.windowNotFound, "Window index \(targetIdx) out of range (found \(windows.count) windows).")
            }
            return windows[targetIdx]
        }

        guard !windows.isEmpty else {
            throw HelperError(.windowNotFound, "Application '\(app.localizedName ?? "")' has no accessible windows.")
        }

        // Prefer focused/main non-minimized window
        let appElement = AXUIElementCreateApplication(app.processIdentifier)
        if let focused = AXHelper.elementAttribute(appElement, kAXFocusedWindowAttribute),
           let focusedWid = PrivateAPIs.windowID(for: focused),
           let match = windows.first(where: { $0.id == focusedWid }) {
            return match
        }
        if let mainWin = AXHelper.elementAttribute(appElement, kAXMainWindowAttribute),
           let mainWid = PrivateAPIs.windowID(for: mainWin),
           let match = windows.first(where: { $0.id == mainWid }) {
            return match
        }
        if let nonMin = windows.first(where: { $0.isMinimized != true }) {
            return nonMin
        }
        return windows[0]
    }

    private func windowCacheKey(pid: pid_t, window: WindowInfoModel) -> WindowCacheKey {
        if let wid = window.id {
            return WindowCacheKey(pid: pid, identifier: .windowId(wid))
        }
        if let axEl = window.axElement {
            return WindowCacheKey(pid: pid, identifier: .axElement(AXElementBox(element: axEl)))
        }
        return WindowCacheKey(pid: pid, identifier: .fallbackIndex(window.index))
    }

    func elementTable(for pid: pid_t, window: WindowInfoModel) -> WindowElementTable {
        let key = windowCacheKey(pid: pid, window: window)
        if let existing = elementTables[key] {
            existing.touch()
            return existing
        }

        pruneTerminatedPidsIfNeeded()

        // Evict only the single least-recently-used window table (never wipe all tables at once).
        if elementTables.count >= Self.maxCachedWindowTables {
            if let lruKey = elementTables.min(by: { $0.value.lastAccessedAt < $1.value.lastAccessedAt })?.key {
                elementTables.removeValue(forKey: lruKey)
                lastTreeTextByWindow.removeValue(forKey: lruKey)
            }
        }

        let table = WindowElementTable()
        elementTables[key] = table
        return table
    }

    func lastSnapshotTreeText(pid: pid_t, window: WindowInfoModel) -> String? {
        lastTreeTextByWindow[windowCacheKey(pid: pid, window: window)]
    }

    func lookupElement(pid: pid_t, window: WindowInfoModel, elementIndex: Int) throws -> AXUIElement {
        let table = elementTable(for: pid, window: window)
        guard let el = table.element(for: elementIndex) else {
            throw HelperError(
                .elementNotFound,
                "Element index \(elementIndex) was not found in the current window snapshot; refresh state with getAppState."
            )
        }

        // Verify live AX validity so stale/detached UI elements fail cleanly with element_not_found.
        var roleVal: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(el, kAXRoleAttribute as CFString, &roleVal)
        if err == .invalidUIElement {
            table.remove(index: elementIndex)
            throw HelperError(
                .elementNotFound,
                "Element index \(elementIndex) is no longer valid in the window; refresh state with getAppState."
            )
        }
        return el
    }

    // MARK: - Snapshot Tree Building

    func buildSnapshot(
        app: NSRunningApplication,
        window: WindowInfoModel,
        rootElementIndex: Int? = nil
    ) throws -> SnapshotBuildResult {
        guard let axWindow = window.axElement else {
            throw HelperError(
                .windowNotFound,
                "Window '\(window.title)' is not currently accessible via Accessibility (it may be on an unvisited Space)."
            )
        }

        let pid = app.processIdentifier
        let appElement = AXUIElementCreateApplication(pid)
        let table = elementTable(for: pid, window: window)
        let isBrowser = isRecognizedBrowser(app.bundleIdentifier)

        let walkRoot: AXUIElement
        if let rootIdx = rootElementIndex {
            walkRoot = try lookupElement(pid: pid, window: window, elementIndex: rootIdx)
        } else {
            walkRoot = axWindow
            table.beginFullSnapshot()
        }

        defer {
            if rootElementIndex == nil {
                table.endFullSnapshot()
            }
        }

        let focusedAX = AXHelper.elementAttribute(appElement, kAXFocusedUIElementAttribute)

        var lines: [String] = []
        var disabledIndexes: [Int] = []
        var nodeCount = 0
        var truncated = false
        var maxDepthReached = false
        var focusedElementId: Int? = nil
        var focusedSummary: String? = nil
        var selectedText: String? = nil

        if let f = focusedAX {
            let focusAttrs = AXHelper.copyMultipleAttributes(
                f,
                [kAXSelectedTextAttribute, kAXRoleAttribute, kAXSubroleAttribute, kAXRoleDescriptionAttribute, "AXDOMIdentifier"]
            )
            if let sel = AXHelper.extractString(focusAttrs[kAXSelectedTextAttribute]),
               !sel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                let role = AXHelper.extractString(focusAttrs[kAXRoleAttribute])
                let subrole = AXHelper.extractString(focusAttrs[kAXSubroleAttribute])
                let roleDesc = AXHelper.extractString(focusAttrs[kAXRoleDescriptionAttribute])
                let domId = AXHelper.extractString(focusAttrs["AXDOMIdentifier"])
                if Security.isSecureTextElement(
                    role: role,
                    subrole: subrole,
                    roleDescription: roleDesc,
                    element: f,
                    domIdentifier: domId,
                    skipElementLookup: true
                ) {
                    selectedText = "[redacted]"
                } else {
                    selectedText = sanitize(sel, limit: 200)
                }
            }
        }

        let nodeCFAttrs = Self.nodeAttributeKeys as CFArray
        let tabCFAttrs = Self.tabChildAttributeKeys as CFArray

        func walk(_ element: AXUIElement, depth: Int, isForcedRoot: Bool, inWebArea: Bool) {
            if nodeCount >= Self.maxNodes {
                truncated = true
                return
            }
            if depth > Self.maxDepth {
                maxDepthReached = true
                return
            }

            // Batched attribute fetch: 1 Mach IPC per node instead of 14+ separate IPCs.
            let attrs = AXHelper.copyMultipleAttributes(element, Self.nodeAttributeKeys, cfAttrs: nodeCFAttrs)

            let role = AXHelper.extractString(attrs[kAXRoleAttribute]) ?? "AXUnknown"
            let subrole = AXHelper.extractString(attrs[kAXSubroleAttribute])
            let roleDesc = AXHelper.extractString(attrs[kAXRoleDescriptionAttribute])
            let title = sanitizeOptional(AXHelper.extractString(attrs[kAXTitleAttribute]))
            let desc = sanitizeOptional(AXHelper.extractString(attrs[kAXDescriptionAttribute]))
            let placeholder = sanitizeOptional(AXHelper.extractString(attrs[kAXPlaceholderValueAttribute]))
            let url = sanitizeOptional(AXHelper.extractString(attrs[kAXURLAttribute]), limit: 300)
            let enabled = AXHelper.extractBool(attrs[kAXEnabledAttribute]) ?? true
            let selected = AXHelper.extractBool(attrs[kAXSelectedAttribute]) ?? false
            let expanded = (AXHelper.extractBool(attrs[kAXExpandedAttribute]) ?? false) ||
                           (AXHelper.extractBool(attrs[kAXDisclosingAttribute]) ?? false)
            let domId = AXHelper.extractString(attrs["AXDOMIdentifier"])
            let isSecure = Security.isSecureTextElement(
                role: role,
                subrole: subrole,
                roleDescription: roleDesc,
                element: element,
                domIdentifier: domId,
                skipElementLookup: true
            )
            let rawValue: String? = isSecure ? "[redacted]" : sanitizeOptional(AXHelper.extractString(attrs[kAXValueAttribute]), limit: 500)
            let isSettable = isValueInputRole(role) && AXHelper.isAttributeSettable(element, kAXValueAttribute)
            let actions = AXHelper.actionNames(element)
            let secondaryActions = filterSecondaryActions(actions)
            let isFocused = focusedAX.map { CFEqual($0, element) } ?? false

            var children = AXHelper.extractElementArray(attrs[kAXChildrenAttribute])
            if children.isEmpty {
                children = AXHelper.elementArrayAttribute(element, kAXVisibleChildrenAttribute)
            }

            // Skip empty leaf AXStaticText
            if !isForcedRoot && role == kAXStaticTextRole && children.isEmpty {
                let hasAnyText = (title != nil) || (desc != nil) || (rawValue != nil)
                if !hasAnyText {
                    return
                }
            }

            let elide = !isForcedRoot && shouldElide(
                role: role,
                title: title,
                desc: desc,
                value: rawValue,
                placeholder: placeholder,
                url: url,
                enabled: enabled,
                selected: selected,
                expanded: expanded,
                isSettable: isSettable,
                isFocused: isFocused,
                actions: actions
            )

            var childDepth = depth
            if !elide {
                let idx = table.index(for: element)
                nodeCount += 1

                if !enabled {
                    disabledIndexes.append(idx)
                }

                let formattedRole = formatRole(role: role, subrole: subrole)
                let line = renderElementLine(
                    depth: depth,
                    index: idx,
                    role: formattedRole,
                    selected: selected,
                    expanded: expanded,
                    settable: isSettable,
                    disabled: !enabled,
                    title: title,
                    desc: desc,
                    value: rawValue,
                    placeholder: placeholder,
                    url: url,
                    secondaryActions: secondaryActions
                )
                lines.append(line)

                if isFocused {
                    focusedElementId = idx
                    focusedSummary = "\(idx) \(formattedRole)\(title.map { " \($0)" } ?? "")"
                }

                childDepth = depth + 1
            }

            if children.isEmpty {
                return
            }

            if childDepth > Self.maxDepth {
                maxDepthReached = true
                return
            }

            let nextInWebArea = inWebArea || (role == "AXWebArea")

            // Browser tab-strip compaction (>= 10 tabs -> omit inactive tabs).
            // Short-circuit when < 10 children, inside AXWebArea, or outside tab-strip container roles.
            var childrenToWalk = children
            var omittedTabsCount = 0
            if isBrowser && !nextInWebArea && children.count >= 10 && Self.tabStripParentRoles.contains(role) {
                let compacted = compactTabStripIfNeeded(children, tabCFAttrs: tabCFAttrs)
                childrenToWalk = compacted.kept
                omittedTabsCount = compacted.omittedTabs
            }

            for (childOffset, child) in childrenToWalk.enumerated() {
                if nodeCount >= Self.maxNodes {
                    truncated = true
                    let remaining = childrenToWalk.count - childOffset
                    if remaining > 0 {
                        let tabs = String(repeating: "\t", count: childDepth)
                        lines.append("\(tabs)... \(remaining) more not shown (snapshot limit)")
                    }
                    break
                }
                walk(child, depth: childDepth, isForcedRoot: false, inWebArea: nextInWebArea)
            }

            if omittedTabsCount > 0 {
                let tabs = String(repeating: "\t", count: childDepth)
                lines.append("\(tabs)... \(omittedTabsCount) inactive browser tabs omitted")
            }
        }

        if rootElementIndex != nil {
            walk(walkRoot, depth: 0, isForcedRoot: true, inWebArea: false)
        } else {
            let topChildren = fetchChildren(of: walkRoot)
            for (offset, child) in topChildren.enumerated() {
                if nodeCount >= Self.maxNodes {
                    truncated = true
                    let remaining = topChildren.count - offset
                    if remaining > 0 {
                        lines.append("... \(remaining) more not shown (snapshot limit)")
                    }
                    break
                }
                walk(child, depth: 0, isForcedRoot: false, inWebArea: false)
            }
        }

        // Compose structured snapshot header + body + footer
        let appModel = appModel(from: app)
        let appKey = appModel.bundleId ?? appModel.name
        let winKey = window.id.map { String($0) } ?? "window-index:\(window.index)"
        let snapshotId = "\(appKey):\(pid):\(winKey)"

        var headerLines: [String] = [
            "App=\(appKey) (pid \(pid))",
            "Window: \"\(sanitize(window.title, limit: 200))\", App: \(appModel.name).",
        ]
        if let rootIdx = rootElementIndex {
            headerLines.append("Showing element \(rootIdx) and its descendants.")
        }

        var footerLines: [String] = []
        if let sel = selectedText {
            footerLines.append("Selected text: [\(sel)]")
        }
        if let summary = focusedSummary {
            footerLines.append("The focused UI element is \(summary).")
        } else if rootElementIndex != nil {
            footerLines.append("No UI element inside this one is focused.")
        } else {
            footerLines.append("No UI element is currently focused.")
        }

        let bodyText = lines.joined(separator: "\n")
        let treeText: String
        if bodyText.isEmpty {
            treeText = headerLines.joined(separator: "\n") + "\n\n" + footerLines.joined(separator: "\n")
        } else {
            treeText = headerLines.joined(separator: "\n") + "\n\n" + bodyText + "\n\n" + footerLines.joined(separator: "\n")
        }

        if rootElementIndex == nil {
            lastTreeTextByWindow[windowCacheKey(pid: pid, window: window)] = treeText
        }

        return SnapshotBuildResult(
            snapshotId: snapshotId,
            app: appModel,
            window: window,
            treeText: treeText,
            elementCount: nodeCount,
            focusedElementId: focusedElementId,
            disabledElementIndexes: disabledIndexes,
            rootElementIndex: rootElementIndex,
            truncated: truncated,
            maxDepthReached: maxDepthReached
        )
    }

    // MARK: - Formatting & Heuristics

    private func fetchChildren(of element: AXUIElement) -> [AXUIElement] {
        let children = AXHelper.elementArrayAttribute(element, kAXChildrenAttribute)
        if !children.isEmpty {
            return children
        }
        return AXHelper.elementArrayAttribute(element, kAXVisibleChildrenAttribute)
    }

    private func compactTabStripIfNeeded(
        _ children: [AXUIElement],
        tabCFAttrs: CFArray
    ) -> (kept: [AXUIElement], omittedTabs: Int) {
        guard children.count >= 10 else {
            return (children, 0)
        }

        var tabFlags: [Bool] = []
        var selectedTabFlags: [Bool] = []
        tabFlags.reserveCapacity(children.count)
        selectedTabFlags.reserveCapacity(children.count)

        var tabCount = 0
        var selectedCount = 0

        for child in children {
            let attrs = AXHelper.copyMultipleAttributes(child, Self.tabChildAttributeKeys, cfAttrs: tabCFAttrs)
            let role = AXHelper.extractString(attrs[kAXRoleAttribute]) ?? ""
            let subrole = AXHelper.extractString(attrs[kAXSubroleAttribute]) ?? ""
            let roleDesc = (AXHelper.extractString(attrs[kAXRoleDescriptionAttribute]) ?? "").lowercased()
            let isTab = role == "AXTab" || (role == kAXRadioButtonRole && subrole == "AXTabButton") || roleDesc == "tab"
            tabFlags.append(isTab)
            if isTab {
                tabCount += 1
                let isSel = (AXHelper.extractBool(attrs[kAXSelectedAttribute]) ?? false) ||
                            ((AXHelper.extractDouble(attrs[kAXValueAttribute]) ?? 0) == 1.0)
                selectedTabFlags.append(isSel)
                if isSel { selectedCount += 1 }
            } else {
                selectedTabFlags.append(false)
            }
        }

        guard tabCount >= 10 && selectedCount >= 1 else {
            return (children, 0)
        }

        var kept: [AXUIElement] = []
        kept.reserveCapacity(children.count - (tabCount - selectedCount))
        for i in 0..<children.count {
            if !tabFlags[i] || selectedTabFlags[i] {
                kept.append(children[i])
            }
        }
        return (kept, tabCount - selectedCount)
    }

    private func shouldElide(
        role: String,
        title: String?,
        desc: String?,
        value: String?,
        placeholder: String?,
        url: String?,
        enabled: Bool,
        selected: Bool,
        expanded: Bool,
        isSettable: Bool,
        isFocused: Bool,
        actions: [String]
    ) -> Bool {
        let elidableRoles: Set<String> = [
            "AXGroup",
            "AXUnknown",
            "AXGenericElement",
            "AXSplitGroup",
            "AXLayoutArea",
            "AXLayoutItem",
        ]
        guard elidableRoles.contains(role) else { return false }
        if title != nil || desc != nil || value != nil || placeholder != nil || url != nil {
            return false
        }
        if !enabled || selected || expanded || isSettable || isFocused {
            return false
        }
        let interactiveActions: Set<String> = [kAXPressAction, kAXConfirmAction, kAXShowMenuAction, kAXPickAction]
        if actions.contains(where: { interactiveActions.contains($0) }) {
            return false
        }
        return true
    }

    private func isValueInputRole(_ role: String) -> Bool {
        let inputRoles: Set<String> = [
            kAXTextFieldRole,
            kAXTextAreaRole,
            kAXComboBoxRole,
            "AXSearchField",
            "AXSecureTextField",
            kAXSliderRole,
            kAXPopUpButtonRole,
            kAXCheckBoxRole,
            kAXRadioButtonRole,
            "AXIncrementor",
            "AXSwitch",
        ]
        return inputRoles.contains(role)
    }

    private func filterSecondaryActions(_ actions: [String]) -> [String] {
        let ignored: Set<String> = [
            kAXPressAction,
            kAXCancelAction,
            kAXConfirmAction,
            "AXScrollToVisible",
            kAXRaiseAction,
            kAXPickAction,
            "AXShowDefaultUI",
        ]
        var seen = Set<String>()
        var out: [String] = []
        for act in actions where !ignored.contains(act) {
            let formatted = AXHelper.formatSecondaryActionDisplayName(act)
            if !formatted.isEmpty && !seen.contains(formatted) {
                seen.insert(formatted)
                out.append(formatted)
            }
        }
        return out
    }

    private func formatRole(role: String, subrole: String?) -> String {
        if subrole == "AXSecureTextField" { return "secure text field" }
        if subrole == "AXSearchField" { return "search field" }
        if subrole == "AXTabButton" { return "tab" }
        if subrole == "AXSwitch" { return "switch" }

        switch role {
        case "AXButton": return "button"
        case "AXStaticText": return "text"
        case "AXTextField": return "text field"
        case "AXTextArea": return "text area"
        case "AXSecureTextField": return "secure text field"
        case "AXSearchField": return "search field"
        case "AXLink": return "link"
        case "AXCheckBox": return "checkbox"
        case "AXRadioButton": return "radio button"
        case "AXPopUpButton": return "popup button"
        case "AXComboBox": return "combo box"
        case "AXMenuButton": return "menu button"
        case "AXTab": return "tab"
        case "AXTabGroup": return "tab group"
        case "AXWebArea": return "web area"
        case "AXGroup": return "group"
        case "AXWindow": return "window"
        case "AXToolbar": return "toolbar"
        case "AXScrollArea": return "scroll area"
        case "AXScrollBar": return "scroll bar"
        case "AXList": return "list"
        case "AXTable": return "table"
        case "AXOutline": return "outline"
        case "AXRow": return "row"
        case "AXCell": return "cell"
        case "AXColumn": return "column"
        case "AXImage": return "image"
        case "AXHeading": return "heading"
        case "AXMenu": return "menu"
        case "AXMenuItem": return "menu item"
        case "AXMenuBar": return "menu bar"
        case "AXMenuBarItem": return "menu bar item"
        case "AXSlider": return "slider"
        case "AXSheet": return "sheet"
        case "AXDialog": return "dialog"
        case "AXPopover": return "popover"
        case "AXDisclosureTriangle": return "disclosure triangle"
        default:
            let stripped = role.hasPrefix("AX") ? String(role.dropFirst(2)) : role
            var out = ""
            for (idx, ch) in stripped.enumerated() {
                if idx > 0 && ch.isUppercase {
                    out.append(" ")
                }
                out.append(ch.lowercased())
            }
            return out.isEmpty ? "unknown" : out
        }
    }

    private func renderElementLine(
        depth: Int,
        index: Int,
        role: String,
        selected: Bool,
        expanded: Bool,
        settable: Bool,
        disabled: Bool,
        title: String?,
        desc: String?,
        value: String?,
        placeholder: String?,
        url: String?,
        secondaryActions: [String]
    ) -> String {
        let tabs = String(repeating: "\t", count: depth)
        var head = "\(tabs)\(index) \(role)"

        var traits: [String] = []
        if selected { traits.append("selected") }
        if expanded { traits.append("expanded") }
        if settable { traits.append("settable") }
        if disabled { traits.append("disabled") }
        if !traits.isEmpty {
            head += " (\(traits.joined(separator: ", ")))"
        }

        // Choose primary inline name
        let primaryName: String?
        let emitDescription: String?
        let emitValue: String?

        if let t = title {
            primaryName = t
            emitDescription = (desc != t) ? desc : nil
            emitValue = (value != t) ? value : nil
        } else if role == "text", let v = value {
            primaryName = v
            emitDescription = (desc != v) ? desc : nil
            emitValue = nil
        } else if let d = desc {
            primaryName = d
            emitDescription = nil
            emitValue = (value != d) ? value : nil
        } else {
            primaryName = nil
            emitDescription = nil
            emitValue = value
        }

        if let name = primaryName {
            head += " \(name)"
        }

        var extras: [String] = []
        if let d = emitDescription {
            extras.append("Description: \(d)")
        }
        if let v = emitValue {
            extras.append("Value: \(v)")
        }
        if let p = placeholder {
            extras.append("Placeholder: \(p)")
        }
        if let u = url {
            extras.append("URL: \(u)")
        }
        if !secondaryActions.isEmpty {
            extras.append("Secondary Actions: \(secondaryActions.joined(separator: ", "))")
        }

        if extras.isEmpty {
            return head
        }
        return "\(head), \(extras.joined(separator: ", "))"
    }

    /// Collapses all whitespace and newlines (including CRLF `\r\n`) into single ASCII spaces in O(min(N, limit)) time.
    private func sanitize(_ raw: String, limit: Int = 500) -> String {
        guard limit > 0 else { return "" }
        var result = ""
        result.reserveCapacity(min(raw.utf8.count, limit + 3))
        var outCount = 0
        var pendingSpace = false
        var truncated = false

        for ch in raw {
            if ch.isWhitespace || ch.isNewline {
                if outCount > 0 {
                    pendingSpace = true
                }
                continue
            }
            if pendingSpace {
                if outCount >= limit {
                    truncated = true
                    break
                }
                result.append(" ")
                outCount += 1
                pendingSpace = false
            }
            if outCount >= limit {
                truncated = true
                break
            }
            result.append(ch)
            outCount += 1
        }

        if truncated {
            if result.last == " " {
                result.removeLast()
            }
            result.append("...")
        }
        return result
    }

    private func sanitizeOptional(_ raw: String?, limit: Int = 500) -> String? {
        guard let raw = raw else { return nil }
        let s = sanitize(raw, limit: limit)
        return s.isEmpty ? nil : s
    }
}
