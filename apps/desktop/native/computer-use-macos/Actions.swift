import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

// MARK: - Verification Types

enum ActionVerification {
    case verified(property: String)
    case unverified(reason: String, actualPreview: String?)

    func toJSON() -> JSONValue {
        switch self {
        case .verified(let prop):
            return .object([
                "state": .string("verified"),
                "property": .string(prop),
            ])
        case .unverified(let reason, let preview):
            var obj: [String: JSONValue] = [
                "state": .string("unverified"),
                "reason": .string(reason),
            ]
            if let preview = preview {
                obj["actualPreview"] = .string(preview)
            }
            return .object(obj)
        }
    }
}

struct ScrollPositionChange {
    let axis: String
    let before: Double
    let after: Double

    func toJSON() -> JSONValue {
        .object([
            "axis": .string(axis),
            "before": .double(before),
            "after": .double(after),
        ])
    }
}

struct ActionMeta {
    let delivery: String
    let path: String
    let actionName: String?
    let fallbackReason: String?
    let targetWindowId: CGWindowID?
    let targetWindowIndex: Int?
    let scrollPosition: ScrollPositionChange?
    let verification: ActionVerification

    func toJSON() -> JSONValue {
        var obj: [String: JSONValue] = [
            "delivery": .string(delivery),
            "path": .string(path),
            "actionName": .optionalString(actionName),
            "fallbackReason": .optionalString(fallbackReason),
            "targetWindowId": .optionalInt(targetWindowId.map { Int($0) }),
            "targetWindowIndex": .optionalInt(targetWindowIndex),
            "verification": verification.toJSON(),
        ]
        if let sp = scrollPosition {
            obj["scrollPosition"] = sp.toJSON()
        }
        return .object(obj)
    }
}

// MARK: - Text Insertion Readback Settler

enum TextInsertionReadback {
    private static let intervalSeconds = 0.025
    private static let quietSeconds = 0.5
    private static let capSeconds = 2.0

    struct PreState {
        let element: AXUIElement
        let isSecure: Bool
        let currentValue: String?
        let selection: CFRange?
    }

    static func captureFocusedPreState(pid: pid_t) -> PreState? {
        let appElement = AXUIElementCreateApplication(pid)
        guard let focused = AXHelper.elementAttribute(appElement, kAXFocusedUIElementAttribute) else {
            return nil
        }
        let attrs = AXHelper.copyMultipleAttributes(
            focused,
            [
                kAXRoleAttribute,
                kAXSubroleAttribute,
                kAXRoleDescriptionAttribute,
                "AXDOMIdentifier",
                kAXValueAttribute,
                kAXSelectedTextRangeAttribute,
            ]
        )
        let role = AXHelper.extractString(attrs[kAXRoleAttribute])
        let subrole = AXHelper.extractString(attrs[kAXSubroleAttribute])
        let roleDesc = AXHelper.extractString(attrs[kAXRoleDescriptionAttribute])
        let domId = AXHelper.extractString(attrs["AXDOMIdentifier"])
        let isSecure = Security.isSecureTextElement(
            role: role,
            subrole: subrole,
            roleDescription: roleDesc,
            element: focused,
            domIdentifier: domId,
            skipElementLookup: true
        )
        let value = isSecure ? nil : AXHelper.extractString(attrs[kAXValueAttribute])
        let range: CFRange?
        if let rawRange = attrs[kAXSelectedTextRangeAttribute], CFGetTypeID(rawRange) == AXValueGetTypeID() {
            let axVal = rawRange as! AXValue
            if AXValueGetType(axVal) == .cfRange {
                var r = CFRange(location: 0, length: 0)
                range = AXValueGetValue(axVal, .cfRange, &r) ? r : nil
            } else {
                range = nil
            }
        } else {
            range = nil
        }
        return PreState(element: focused, isSecure: isSecure, currentValue: value, selection: range)
    }

    static func expectedValue(current: String, selection: CFRange?, inserting: String) -> String {
        let ns = current as NSString
        if let sel = selection, sel.location >= 0, sel.length >= 0, sel.location <= ns.length {
            let clampedLen = min(sel.length, ns.length - sel.location)
            return ns.replacingCharacters(in: NSRange(location: sel.location, length: clampedLen), with: inserting)
        }
        return current + inserting
    }

    private static func matchesExpected(_ observed: String, expected: String) -> Bool {
        if observed == expected {
            return true
        }
        if observed.count >= 500 && observed.hasSuffix("...") && expected.hasPrefix(String(observed.dropLast(3))) {
            return true
        }
        return false
    }

    static func settle(
        pre: PreState?,
        inserting: String,
        fallbackUnverifiedReason: String
    ) -> ActionVerification {
        guard let pre = pre else {
            return .unverified(reason: fallbackUnverifiedReason, actualPreview: nil)
        }
        if pre.isSecure {
            return .unverified(reason: "readback_unsupported", actualPreview: "[redacted]")
        }
        guard let beforeVal = pre.currentValue else {
            return .unverified(reason: fallbackUnverifiedReason, actualPreview: nil)
        }

        let expected = expectedValue(current: beforeVal, selection: pre.selection, inserting: inserting)
        let start = CFAbsoluteTimeGetCurrent()
        let deadline = start + capSeconds
        var lastObserved = AXHelper.stringAttribute(pre.element, kAXValueAttribute)
        if let initial = lastObserved, matchesExpected(initial, expected: expected) {
            return .verified(property: "focusedText")
        }
        var lastChangeAt = start

        while CFAbsoluteTimeGetCurrent() < deadline {
            usleep(useconds_t(intervalSeconds * 1_000_000))
            let now = CFAbsoluteTimeGetCurrent()
            let current = AXHelper.stringAttribute(pre.element, kAXValueAttribute)
            if let cur = current, matchesExpected(cur, expected: expected) {
                return .verified(property: "focusedText")
            }
            if current != lastObserved {
                lastObserved = current
                lastChangeAt = now
            }
            if now - lastChangeAt >= quietSeconds {
                break
            }
        }

        guard let observed = lastObserved else {
            return .unverified(reason: "readback_unsupported", actualPreview: nil)
        }
        if matchesExpected(observed, expected: expected) {
            return .verified(property: "focusedText")
        }
        if observed == beforeVal && !inserting.isEmpty {
            return .unverified(reason: "text_mismatch", actualPreview: String(observed.prefix(500)))
        }
        // Accept cases where app auto-normalizes whitespace/newlines while containing inserted text
        if !inserting.isEmpty && observed.contains(inserting) {
            return .verified(property: "focusedText")
        }
        return .unverified(reason: "text_mismatch", actualPreview: String(observed.prefix(500)))
    }
}

// MARK: - Action Executor & RPC Dispatcher

final class ActionExecutor: @unchecked Sendable {
    private let treeEngine = AccessibilityTreeEngine()
    private static let maxClipboardUTF8Bytes = 256 * 1024

    func dispatch(method: String, params: [String: Any]) throws -> (result: JSONValue, shouldTerminate: Bool) {
        switch method {
        case "handshake":
            return (ProtocolResponses.handshake(), false)
        case "permissions":
            return (try Permissions.handlePermissionsRPC(params: params), false)
        case "listApps":
            return (treeEngine.listApps(), false)
        case "launchApp":
            return (try handleLaunchApp(params: params), false)
        case "listWindows":
            return (try handleListWindows(params: params), false)
        case "getAppState":
            return (try handleGetAppState(params: params), false)
        case "click":
            return (try handleClick(params: params), false)
        case "performSecondaryAction":
            return (try handlePerformSecondaryAction(params: params), false)
        case "scroll":
            return (try handleScroll(params: params), false)
        case "drag":
            return (try handleDrag(params: params), false)
        case "typeText":
            return (try handleTypeText(params: params), false)
        case "pressKey":
            return (try handlePressKey(params: params), false)
        case "hotkey":
            return (try handleHotkey(params: params), false)
        case "pasteText":
            return (try handlePasteText(params: params), false)
        case "setValue":
            return (try handleSetValue(params: params), false)
        case "setOverlayEnabled":
            return (try handleSetOverlayEnabled(params: params), false)
        case "terminate":
            ControlOverlay.shared.hideImmediately()
            return (.object(["terminated": .bool(true)]), true)
        default:
            throw HelperError(.unsupportedCapability, "Unknown RPC method '\(method)'.")
        }
    }

    // MARK: - Discovery & Observation

    private func handleLaunchApp(params: [String: Any]) throws -> JSONValue {
        let reader = ParamReader(dict: params)
        let app = try reader.requiredString("app")
        let activate = try reader.bool("activate") ?? false
        return try treeEngine.launchApp(query: app, activate: activate)
    }

    private func handleListWindows(params: [String: Any]) throws -> JSONValue {
        let reader = ParamReader(dict: params)
        let app = try reader.requiredString("app")
        return try treeEngine.listWindows(appQuery: app)
    }

    private func handleSetOverlayEnabled(params: [String: Any]) throws -> JSONValue {
        let reader = ParamReader(dict: params)
        let enabled = try reader.requiredBool("enabled")
        let applied = ControlOverlay.shared.setEnabled(enabled)
        return .object([
            "enabled": .bool(applied),
        ])
    }

    private func handleGetAppState(params: [String: Any]) throws -> JSONValue {
        let reader = ParamReader(dict: params)
        let obs = try reader.parseObserveParams()
        let rootElementIndex = try reader.positiveInt("rootElementIndex")

        let app = try treeEngine.resolveRunningApp(obs.app)
        var window = try treeEngine.resolveWindow(for: app, windowId: obs.windowId, windowIndex: obs.windowIndex)

        return try withWindowOverlay(app: app, window: window) { overlayState in
            window = prepareForegroundIfNeeded(app: app, window: window, restoreWindow: obs.restoreWindow)
            overlayState.window = window

            let snapshot = try treeEngine.buildSnapshot(app: app, window: window, rootElementIndex: rootElementIndex)
            overlayState.window = snapshot.window
            let (shotJSON, statusJSON) = try ScreenshotCapture.capture(window: window, params: obs)

            return .object([
                "snapshot": snapshot.toSnapshotJSON(),
                "screenshot": shotJSON,
                "screenshotStatus": statusJSON,
            ])
        }
    }

    // MARK: - Shared Helpers

    private final class OverlayCompletionState {
        var app: NSRunningApplication
        var window: WindowInfoModel
        var windowClosed: Bool = false

        init(app: NSRunningApplication, window: WindowInfoModel) {
            self.app = app
            self.window = window
        }
    }

    private func withWindowOverlay<T>(
        app: NSRunningApplication,
        window: WindowInfoModel,
        body: (OverlayCompletionState) throws -> T
    ) rethrows -> T {
        let state = OverlayCompletionState(app: app, window: window)
        let startAppName = app.localizedName ?? app.bundleIdentifier ?? "pid:\(app.processIdentifier)"
        ControlOverlay.shared.beginAction(
            pid: app.processIdentifier,
            windowID: window.id,
            appName: startAppName,
            bundleId: app.bundleIdentifier,
            windowTitle: window.title
        )
        defer {
            if state.windowClosed {
                ControlOverlay.shared.hideImmediately()
            } else {
                let endAppName = state.app.localizedName ?? state.app.bundleIdentifier ?? "pid:\(state.app.processIdentifier)"
                ControlOverlay.shared.endAction(
                    pid: state.app.processIdentifier,
                    windowID: state.window.id,
                    appName: endAppName,
                    bundleId: state.app.bundleIdentifier,
                    windowTitle: state.window.title
                )
            }
        }
        return try body(state)
    }

    /// When `restoreWindow` is true, unminimizes/activates the window FIRST, polls until active &
    /// geometry settles, and refreshes `WindowInfoModel` before any frame/hit-test/pre-state work.
    private func prepareForegroundIfNeeded(
        app: NSRunningApplication,
        window: WindowInfoModel,
        restoreWindow: Bool
    ) -> WindowInfoModel {
        guard restoreWindow else { return window }
        BackgroundInputTransport.bringWindowToForeground(app: app, window: window)
        if let wid = window.id,
           let refreshed = try? treeEngine.resolveWindow(for: app, windowId: Int(wid), windowIndex: nil) {
            return refreshed
        }
        return (try? treeEngine.resolveWindow(for: app, windowId: nil, windowIndex: window.index)) ?? window
    }

    private func windowListSignature(for app: NSRunningApplication) -> String {
        treeEngine.fastWindowListSignature(for: app.processIdentifier)
    }

    /// Lightweight pre/post fingerprint of a target element + focused element (1-2 IPCs, not 1200 nodes).
    private func elementStateFingerprint(_ element: AXUIElement, pid: pid_t) -> String {
        let attrs = AXHelper.copyMultipleAttributes(
            element,
            [kAXRoleAttribute, kAXTitleAttribute, kAXValueAttribute, kAXSelectedAttribute, kAXExpandedAttribute, kAXEnabledAttribute]
        )
        let role = AXHelper.extractString(attrs[kAXRoleAttribute]) ?? ""
        let title = AXHelper.extractString(attrs[kAXTitleAttribute]) ?? ""
        let val = AXHelper.extractString(attrs[kAXValueAttribute]) ?? ""
        let sel = AXHelper.extractBool(attrs[kAXSelectedAttribute]).map { $0 ? "1" : "0" } ?? ""
        let exp = AXHelper.extractBool(attrs[kAXExpandedAttribute]).map { $0 ? "1" : "0" } ?? ""
        let en = AXHelper.extractBool(attrs[kAXEnabledAttribute]).map { $0 ? "1" : "0" } ?? ""
        let focused = AXHelper.elementAttribute(AXUIElementCreateApplication(pid), kAXFocusedUIElementAttribute)
        let focusHash = focused.map { String(CFHash($0)) } ?? "nil"
        return "\(role)|\(title)|\(val)|\(sel)|\(exp)|\(en)|\(focusHash)"
    }

    /// Polls a condition with a bounded deadline and returns early as soon as the condition holds.
    private func pollUntil(
        timeoutSeconds: Double,
        intervalMicros: useconds_t = 20_000,
        condition: () -> Bool
    ) {
        let deadline = CFAbsoluteTimeGetCurrent() + timeoutSeconds
        while CFAbsoluteTimeGetCurrent() < deadline {
            if condition() {
                return
            }
            usleep(intervalMicros)
        }
    }

    private func buildActionResponse(
        app: NSRunningApplication,
        originalWindow: WindowInfoModel,
        obs: ObserveParams,
        overlayState: OverlayCompletionState? = nil,
        actionBuilder: (_ postSnapshot: SnapshotBuildResult?, _ effectiveWindow: WindowInfoModel, _ windowChanged: Bool) -> ActionMeta
    ) throws -> JSONValue {
        let currentWindows = (try? treeEngine.discoverWindows(for: app)) ?? []

        var matchedWindow: WindowInfoModel? = nil
        if let wid = originalWindow.id {
            matchedWindow = currentWindows.first(where: { $0.id == wid })
        } else if let origAX = originalWindow.axElement {
            matchedWindow = currentWindows.first(where: { $0.axElement.map { CFEqual($0, origAX) } ?? false })
        }

        if let freshWindow = matchedWindow {
            overlayState?.window = freshWindow
            let postSnapshot = try treeEngine.buildSnapshot(app: app, window: freshWindow, rootElementIndex: nil)
            let (shotJSON, statusJSON) = try ScreenshotCapture.capture(window: freshWindow, params: obs)
            let meta = actionBuilder(postSnapshot, freshWindow, false)
            return .object([
                "snapshot": postSnapshot.toSnapshotJSON(),
                "screenshot": shotJSON,
                "screenshotStatus": statusJSON,
                "action": meta.toJSON(),
            ])
        }

        // Original window disappeared/closed after the action.
        let fallbackWindow: WindowInfoModel?
        if let idx = obs.windowIndex, idx >= 0, idx < currentWindows.count {
            fallbackWindow = currentWindows[idx]
        } else {
            fallbackWindow = currentWindows.first(where: { $0.axElement != nil }) ?? currentWindows.first
        }

        if let switched = fallbackWindow, switched.axElement != nil {
            overlayState?.window = switched
            let postSnapshot = try treeEngine.buildSnapshot(app: app, window: switched, rootElementIndex: nil)
            let (shotJSON, statusJSON) = try ScreenshotCapture.capture(window: switched, params: obs)
            let meta = actionBuilder(postSnapshot, switched, true)
            return .object([
                "snapshot": postSnapshot.toSnapshotJSON(),
                "screenshot": shotJSON,
                "screenshotStatus": statusJSON,
                "action": meta.toJSON(),
            ])
        }

        // No accessible windows remain for the app: do not snapshot or capture the dead window.
        overlayState?.windowClosed = true
        let appModel = treeEngine.appModel(from: app)
        let appKey = appModel.bundleId ?? appModel.name
        let winKey = originalWindow.id.map { String($0) } ?? "window-index:\(originalWindow.index)"
        let closedSnapshot = SnapshotBuildResult(
            snapshotId: "\(appKey):\(app.processIdentifier):\(winKey):closed",
            app: appModel,
            window: originalWindow,
            treeText: "App=\(appKey) (pid \(app.processIdentifier))\nWindow closed after action.\n\nNo UI element is currently focused.",
            elementCount: 0,
            focusedElementId: nil,
            disabledElementIndexes: [],
            rootElementIndex: nil,
            truncated: false,
            maxDepthReached: false
        )
        let closedShotStatus: JSONValue = .object([
            "state": .string("skipped"),
            "reason": .string("window_closed"),
        ])
        let meta = actionBuilder(nil, originalWindow, true)
        return .object([
            "snapshot": closedSnapshot.toSnapshotJSON(),
            "screenshot": .null,
            "screenshotStatus": closedShotStatus,
            "action": meta.toJSON(),
        ])
    }

    private enum WindowReachability {
        case onScreen
        case minimized
        case appHidden
        case otherSpace
    }

    private func windowReachability(app: NSRunningApplication, window: WindowInfoModel) -> WindowReachability {
        if window.isMinimized == true {
            return .minimized
        }
        let isHidden = MainThread.sync { app.isHidden }
        if isHidden {
            return .appHidden
        }
        if window.isOffscreen == true {
            return .otherSpace
        }
        return .onScreen
    }

    private func assertWindowEligibleForBackgroundSynthetic(
        app: NSRunningApplication,
        window: WindowInfoModel,
        restoreWindow: Bool
    ) throws {
        guard !restoreWindow else { return }
        switch windowReachability(app: app, window: window) {
        case .onScreen:
            return
        case .minimized:
            throw HelperError(
                .backgroundUnavailable,
                "Target window is minimized; background synthetic pointer/keyboard input cannot target a minimized window. Use element-based AX actions like setValue or click(elementIndex) instead. Nothing was sent. Ask the user before retrying with restoreWindow: true."
            )
        case .appHidden:
            throw HelperError(
                .backgroundUnavailable,
                "Target application is hidden (Cmd+H); background synthetic pointer/keyboard input cannot reach hidden app windows. Use element-based AX actions like setValue or click(elementIndex) instead. Nothing was sent. Ask the user before retrying with restoreWindow: true."
            )
        case .otherSpace:
            throw HelperError(
                .backgroundUnavailable,
                "Target window is offscreen or on another macOS Space; background synthetic pointer/keyboard input cannot target offscreen windows. Use element-based AX actions like setValue or click(elementIndex) instead. Nothing was sent. Ask the user before retrying with restoreWindow: true."
            )
        }
    }

    private func validateWindowLocalPoint(_ pt: CGPoint, in window: WindowInfoModel, label: String = "coordinates") throws {
        guard window.frame.width > 0, window.frame.height > 0 else {
            throw HelperError(
                .invalidArgument,
                "Target window has empty bounds (\(Int(window.frame.width))x\(Int(window.frame.height)))."
            )
        }
        guard pt.x.isFinite, pt.y.isFinite,
              pt.x >= 0, pt.y >= 0,
              pt.x < window.frame.width, pt.y < window.frame.height
        else {
            throw HelperError(
                .invalidArgument,
                "Window-local \(label) (\(pt.x), \(pt.y)) lie outside target window bounds (\(window.frame.width)x\(window.frame.height))."
            )
        }
    }

    /// Computes window-local click center by intersecting the element frame with the visible window frame first,
    /// allowing partially clipped elements whose visible intersection is inside the window to be targeted cleanly.
    private func windowLocalCenter(of element: AXUIElement, in window: WindowInfoModel) throws -> CGPoint {
        guard let elFrame = AXHelper.frame(of: element), elFrame.width > 0, elFrame.height > 0 else {
            throw HelperError(.elementNotClickable, "Element has no valid frame for coordinate interaction.")
        }
        guard window.frame.width > 0, window.frame.height > 0 else {
            throw HelperError(.elementNotClickable, "Window has empty bounds.")
        }
        let visible = elFrame.intersection(window.frame)
        guard !visible.isNull, visible.width >= 1, visible.height >= 1 else {
            throw HelperError(.elementNotClickable, "Element frame does not intersect visible window bounds.")
        }
        let localX = visible.midX - window.frame.minX
        let localY = visible.midY - window.frame.minY
        return CGPoint(
            x: max(0, min(window.frame.width - 1, localX)),
            y: max(0, min(window.frame.height - 1, localY))
        )
    }

    private func finalizeVerification(_ base: ActionVerification, windowChanged: Bool) -> ActionVerification {
        if windowChanged {
            return .unverified(reason: "window_changed", actualPreview: nil)
        }
        return base
    }

    // MARK: - Click

    private func handleClick(params: [String: Any]) throws -> JSONValue {
        let reader = ParamReader(dict: params)
        let obs = try reader.parseObserveParams()
        let elementIndex = try reader.positiveInt("elementIndex")
        let x = try reader.double("x")
        let y = try reader.double("y")
        let clickCount = try reader.positiveInt("clickCount") ?? 1
        let mouseButton = (try reader.string("mouseButton") ?? "left").lowercased()
        guard ["left", "right", "middle"].contains(mouseButton) else {
            throw HelperError(.invalidArgument, "Invalid 'mouseButton': '\(mouseButton)'. Expected 'left', 'right', or 'middle'.")
        }
        let parsedMods = try KeyMapping.parseModifierList(try reader.string("modifiers"))

        let hasCoords = (x != nil || y != nil)
        if elementIndex != nil && hasCoords {
            throw HelperError(.invalidArgument, "Specify either 'elementIndex' or 'x'/'y', not both.")
        }
        if elementIndex == nil && (x == nil || y == nil) {
            throw HelperError(.invalidArgument, "click requires either 'elementIndex' or both 'x' and 'y'.")
        }

        let app = try treeEngine.resolveRunningApp(obs.app)
        var window = try treeEngine.resolveWindow(for: app, windowId: obs.windowId, windowIndex: obs.windowIndex)
        let delivery = obs.restoreWindow ? "foreground" : "background"

        if let idx = elementIndex {
            let element = try treeEngine.lookupElement(pid: app.processIdentifier, window: window, elementIndex: idx)
            if AXHelper.boolAttribute(element, kAXEnabledAttribute) == false {
                throw HelperError(.elementNotEnabled, "Element \(idx) is disabled and cannot be clicked.")
            }

            try Security.assertBackgroundClickAllowed(
                mouseButton: mouseButton,
                modifiers: parsedMods.names,
                element: element,
                restoreWindow: obs.restoreWindow
            )

            return try withWindowOverlay(app: app, window: window) { overlayState in
                // When restoreWindow is true, bring/unminimize FIRST and refresh window before frame resolution or AXPress.
                window = prepareForegroundIfNeeded(app: app, window: window, restoreWindow: obs.restoreWindow)
                overlayState.window = window

                // Semantic AXPress first for plain unmodified left single-click
                if mouseButton == "left" && clickCount == 1 && parsedMods.set.isEmpty {
                    let advertisedActions = AXHelper.actionNames(element)
                    let supportsPress = advertisedActions.isEmpty || advertisedActions.contains(kAXPressAction)

                    if supportsPress {
                        let cachedPreTree = treeEngine.lastSnapshotTreeText(pid: app.processIdentifier, window: window)
                        let preElemSig = elementStateFingerprint(element, pid: app.processIdentifier)
                        let preWins = windowListSignature(for: app)

                        let err = AXUIElementPerformAction(element, kAXPressAction as CFString)
                        if err == .success {
                            pollUntil(timeoutSeconds: 0.12) {
                                self.windowListSignature(for: app) != preWins ||
                                self.elementStateFingerprint(element, pid: app.processIdentifier) != preElemSig
                            }
                            return try buildActionResponse(app: app, originalWindow: window, obs: obs, overlayState: overlayState) { postSnap, effectiveWin, windowChanged in
                                let postWins = self.windowListSignature(for: app)
                                let postElemSig = self.elementStateFingerprint(element, pid: app.processIdentifier)
                                let treeChanged = cachedPreTree.map { pre in postSnap.map { $0.treeText != pre } ?? true } ?? false
                                let changed = windowChanged || treeChanged || (postWins != preWins) || (postElemSig != preElemSig)
                                let baseVer: ActionVerification = changed
                                    ? .unverified(reason: "accessibility_action_unasserted", actualPreview: nil)
                                    : .unverified(reason: "suspected_noop", actualPreview: nil)
                                return ActionMeta(
                                    delivery: delivery,
                                    path: "accessibility",
                                    actionName: kAXPressAction,
                                    fallbackReason: nil,
                                    targetWindowId: effectiveWin.id,
                                    targetWindowIndex: effectiveWin.index,
                                    scrollPosition: nil,
                                    verification: self.finalizeVerification(baseVer, windowChanged: windowChanged)
                                )
                            }
                        }
                    }

                    // Fallback to synthetic click at element center when AXPress is unsupported
                    try assertWindowEligibleForBackgroundSynthetic(app: app, window: window, restoreWindow: obs.restoreWindow)
                    let center = try windowLocalCenter(of: element, in: window)
                    let useSLPS = BackgroundInputTransport.needsSLPSFocusForClick(
                        element: element,
                        bundleId: app.bundleIdentifier,
                        window: window
                    )
                    let preWins = windowListSignature(for: app)
                    try BackgroundInputTransport.sendClick(
                        app: app,
                        window: window,
                        windowLocalPoint: center,
                        mouseButton: mouseButton,
                        clickCount: clickCount,
                        modifierFlags: parsedMods.flags,
                        useSLPS: useSLPS,
                        foreground: obs.restoreWindow,
                        alreadyBroughtToForeground: obs.restoreWindow
                    )
                    pollUntil(timeoutSeconds: 0.08) { self.windowListSignature(for: app) != preWins }
                    return try buildActionResponse(app: app, originalWindow: window, obs: obs, overlayState: overlayState) { _, effectiveWin, windowChanged in
                        ActionMeta(
                            delivery: delivery,
                            path: "synthetic",
                            actionName: "click",
                            fallbackReason: "actionUnsupported",
                            targetWindowId: effectiveWin.id,
                            targetWindowIndex: effectiveWin.index,
                            scrollPosition: nil,
                            verification: self.finalizeVerification(
                                .unverified(reason: "synthetic_input", actualPreview: nil),
                                windowChanged: windowChanged
                            )
                        )
                    }
                }

                // Modified / multi-click / middle / right click on element center
                try assertWindowEligibleForBackgroundSynthetic(app: app, window: window, restoreWindow: obs.restoreWindow)
                let center = try windowLocalCenter(of: element, in: window)
                let useSLPS = BackgroundInputTransport.needsSLPSFocusForClick(
                    element: element,
                    bundleId: app.bundleIdentifier,
                    window: window
                )
                let preWins = windowListSignature(for: app)
                try BackgroundInputTransport.sendClick(
                    app: app,
                    window: window,
                    windowLocalPoint: center,
                    mouseButton: mouseButton,
                    clickCount: clickCount,
                    modifierFlags: parsedMods.flags,
                    useSLPS: useSLPS,
                    foreground: obs.restoreWindow,
                    alreadyBroughtToForeground: obs.restoreWindow
                )
                pollUntil(timeoutSeconds: 0.08) { self.windowListSignature(for: app) != preWins }
                return try buildActionResponse(app: app, originalWindow: window, obs: obs, overlayState: overlayState) { _, effectiveWin, windowChanged in
                    ActionMeta(
                        delivery: delivery,
                        path: "synthetic",
                        actionName: "click",
                        fallbackReason: nil,
                        targetWindowId: effectiveWin.id,
                        targetWindowIndex: effectiveWin.index,
                        scrollPosition: nil,
                        verification: self.finalizeVerification(
                            .unverified(reason: "synthetic_input", actualPreview: nil),
                            windowChanged: windowChanged
                        )
                    )
                }
            }
        }

        // Coordinate click: validate background eligibility and guards before starting overlay when in background.
        let pt = CGPoint(x: x!, y: y!)
        var preValidatedHitElement: AXUIElement? = nil
        if !obs.restoreWindow {
            try assertWindowEligibleForBackgroundSynthetic(app: app, window: window, restoreWindow: false)
            try validateWindowLocalPoint(pt, in: window, label: "click coordinates")
            let screenPt = CGPoint(x: window.frame.minX + pt.x, y: window.frame.minY + pt.y)
            let appElement = AXUIElementCreateApplication(app.processIdentifier)
            preValidatedHitElement = AXHelper.elementAtPosition(appElement: appElement, screenPoint: screenPt)
            try Security.assertBackgroundClickAllowed(
                mouseButton: mouseButton,
                modifiers: parsedMods.names,
                element: preValidatedHitElement,
                restoreWindow: false
            )
        }

        return try withWindowOverlay(app: app, window: window) { overlayState in
            let hitElement: AXUIElement?
            if obs.restoreWindow {
                window = prepareForegroundIfNeeded(app: app, window: window, restoreWindow: true)
                overlayState.window = window
                try validateWindowLocalPoint(pt, in: window, label: "click coordinates")
                let screenPt = CGPoint(x: window.frame.minX + pt.x, y: window.frame.minY + pt.y)
                let appElement = AXUIElementCreateApplication(app.processIdentifier)
                hitElement = AXHelper.elementAtPosition(appElement: appElement, screenPoint: screenPt)
            } else {
                hitElement = preValidatedHitElement
            }

            let useSLPS = BackgroundInputTransport.needsSLPSFocusForClick(
                element: hitElement,
                bundleId: app.bundleIdentifier,
                window: window
            )
            let preWins = windowListSignature(for: app)
            try BackgroundInputTransport.sendClick(
                app: app,
                window: window,
                windowLocalPoint: pt,
                mouseButton: mouseButton,
                clickCount: clickCount,
                modifierFlags: parsedMods.flags,
                useSLPS: useSLPS,
                foreground: obs.restoreWindow,
                alreadyBroughtToForeground: obs.restoreWindow
            )
            pollUntil(timeoutSeconds: 0.08) { self.windowListSignature(for: app) != preWins }
            return try buildActionResponse(app: app, originalWindow: window, obs: obs, overlayState: overlayState) { _, effectiveWin, windowChanged in
                ActionMeta(
                    delivery: delivery,
                    path: "synthetic",
                    actionName: "click",
                    fallbackReason: nil,
                    targetWindowId: effectiveWin.id,
                    targetWindowIndex: effectiveWin.index,
                    scrollPosition: nil,
                    verification: self.finalizeVerification(
                        .unverified(reason: "synthetic_input", actualPreview: nil),
                        windowChanged: windowChanged
                    )
                )
            }
        }
    }

    // MARK: - Secondary Action

    private func handlePerformSecondaryAction(params: [String: Any]) throws -> JSONValue {
        let reader = ParamReader(dict: params)
        let obs = try reader.parseObserveParams()
        guard let elementIndex = try reader.positiveInt("elementIndex") else {
            throw HelperError(.invalidArgument, "Missing required positive integer 'elementIndex'.")
        }
        let requestedAction = try reader.requiredString("action")

        let app = try treeEngine.resolveRunningApp(obs.app)
        var window = try treeEngine.resolveWindow(for: app, windowId: obs.windowId, windowIndex: obs.windowIndex)
        let element = try treeEngine.lookupElement(pid: app.processIdentifier, window: window, elementIndex: elementIndex)

        if AXHelper.boolAttribute(element, kAXEnabledAttribute) == false {
            throw HelperError(.elementNotEnabled, "Element \(elementIndex) is disabled.")
        }

        let advertised = AXHelper.actionNames(element)
        let reqLower = requestedAction.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let matchedAction = advertised.first(where: { act in
            act.lowercased() == reqLower ||
            AXHelper.formatSecondaryActionDisplayName(act).lowercased() == reqLower
        })

        guard let axAction = matchedAction else {
            throw HelperError(
                .actionNotSupported,
                "Action '\(requestedAction)' is not advertised on element \(elementIndex). Available: \(advertised.joined(separator: ", "))"
            )
        }

        try Security.assertBackgroundSecondaryActionAllowed(
            resolvedAction: axAction,
            element: element,
            restoreWindow: obs.restoreWindow
        )

        return try withWindowOverlay(app: app, window: window) { overlayState in
            window = prepareForegroundIfNeeded(app: app, window: window, restoreWindow: obs.restoreWindow)
            overlayState.window = window

            let cachedPreTree = treeEngine.lastSnapshotTreeText(pid: app.processIdentifier, window: window)
            let preElemSig = elementStateFingerprint(element, pid: app.processIdentifier)
            let preWins = windowListSignature(for: app)

            let err = AXUIElementPerformAction(element, axAction as CFString)
            guard err == .success else {
                throw HelperError(.accessibilityError, "AXUIElementPerformAction('\(axAction)') failed with error \(err.rawValue).")
            }

            pollUntil(timeoutSeconds: 0.12) {
                self.windowListSignature(for: app) != preWins ||
                self.elementStateFingerprint(element, pid: app.processIdentifier) != preElemSig
            }

            return try buildActionResponse(app: app, originalWindow: window, obs: obs, overlayState: overlayState) { postSnap, effectiveWin, windowChanged in
                let postWins = self.windowListSignature(for: app)
                let postElemSig = self.elementStateFingerprint(element, pid: app.processIdentifier)
                let treeChanged = cachedPreTree.map { pre in postSnap.map { $0.treeText != pre } ?? true } ?? false
                let changed = windowChanged || treeChanged || (postWins != preWins) || (postElemSig != preElemSig)
                let baseVer: ActionVerification = changed
                    ? .unverified(reason: "accessibility_action_unasserted", actualPreview: nil)
                    : .unverified(reason: "suspected_noop", actualPreview: nil)
                return ActionMeta(
                    delivery: obs.restoreWindow ? "foreground" : "background",
                    path: "accessibility",
                    actionName: axAction,
                    fallbackReason: nil,
                    targetWindowId: effectiveWin.id,
                    targetWindowIndex: effectiveWin.index,
                    scrollPosition: nil,
                    verification: self.finalizeVerification(baseVer, windowChanged: windowChanged)
                )
            }
        }
    }

    // MARK: - Scroll

    private func findEnclosingScrollBar(for element: AXUIElement?, vertical: Bool) -> AXUIElement? {
        var current = element
        var hops = 0
        while let node = current, hops < 32 {
            hops += 1
            let role = AXHelper.stringAttribute(node, kAXRoleAttribute) ?? ""
            if role == kAXScrollAreaRole {
                let attr = vertical ? kAXVerticalScrollBarAttribute : kAXHorizontalScrollBarAttribute
                if let bar = AXHelper.elementAttribute(node, attr) {
                    return bar
                }
            }
            if role == kAXWindowRole {
                break
            }
            current = AXHelper.elementAttribute(node, kAXParentAttribute)
        }
        return nil
    }

    private func handleScroll(params: [String: Any]) throws -> JSONValue {
        let reader = ParamReader(dict: params)
        let obs = try reader.parseObserveParams()
        let elementIndex = try reader.positiveInt("elementIndex")
        let x = try reader.double("x")
        let y = try reader.double("y")
        let direction = try reader.requiredString("direction").lowercased()
        guard ["up", "down", "left", "right"].contains(direction) else {
            throw HelperError(.invalidArgument, "Invalid scroll 'direction': '\(direction)'. Expected up, down, left, or right.")
        }
        let pages = try reader.double("pages") ?? 1.0
        guard pages > 0 && pages <= 50 else {
            throw HelperError(.invalidArgument, "Parameter 'pages' must be between 0 and 50.")
        }

        let hasCoords = (x != nil || y != nil)
        if elementIndex != nil && hasCoords {
            throw HelperError(.invalidArgument, "Specify either 'elementIndex' or 'x'/'y', not both.")
        }
        if (x == nil) != (y == nil) {
            throw HelperError(.invalidArgument, "scroll requires both 'x' and 'y' when specifying coordinates.")
        }

        let app = try treeEngine.resolveRunningApp(obs.app)
        var window = try treeEngine.resolveWindow(for: app, windowId: obs.windowId, windowIndex: obs.windowIndex)
        if !obs.restoreWindow {
            try assertWindowEligibleForBackgroundSynthetic(app: app, window: window, restoreWindow: false)
        }

        return try withWindowOverlay(app: app, window: window) { overlayState in
            window = prepareForegroundIfNeeded(app: app, window: window, restoreWindow: obs.restoreWindow)
            overlayState.window = window
            try assertWindowEligibleForBackgroundSynthetic(app: app, window: window, restoreWindow: obs.restoreWindow)

            let isVertical = (direction == "up" || direction == "down")
            let axis = isVertical ? "vertical" : "horizontal"

            let targetElement: AXUIElement?
            let localPt: CGPoint
            if let idx = elementIndex {
                let el = try treeEngine.lookupElement(pid: app.processIdentifier, window: window, elementIndex: idx)
                targetElement = el
                localPt = (try? windowLocalCenter(of: el, in: window)) ?? CGPoint(x: window.frame.width / 2, y: window.frame.height / 2)
            } else if let cx = x, let cy = y {
                localPt = CGPoint(x: cx, y: cy)
                try validateWindowLocalPoint(localPt, in: window, label: "scroll coordinates")
                let screenPt = CGPoint(x: window.frame.minX + cx, y: window.frame.minY + cy)
                targetElement = AXHelper.elementAtPosition(appElement: AXUIElementCreateApplication(app.processIdentifier), screenPoint: screenPt)
            } else {
                guard window.frame.width > 0, window.frame.height > 0 else {
                    throw HelperError(.invalidArgument, "Target window has empty bounds for scroll.")
                }
                localPt = CGPoint(x: window.frame.width / 2, y: window.frame.height / 2)
                let screenPt = CGPoint(x: window.frame.midX, y: window.frame.midY)
                targetElement = AXHelper.elementAtPosition(appElement: AXUIElementCreateApplication(app.processIdentifier), screenPoint: screenPt)
            }

            let scrollBar = findEnclosingScrollBar(for: targetElement, vertical: isVertical)
            let beforePos = scrollBar.flatMap { AXHelper.doubleAttribute($0, kAXValueAttribute) }

            try BackgroundInputTransport.sendScroll(
                app: app,
                window: window,
                windowLocalPoint: localPt,
                direction: direction,
                pages: pages,
                foreground: obs.restoreWindow,
                alreadyBroughtToForeground: obs.restoreWindow
            )

            var afterPos: Double? = nil
            if let bar = scrollBar {
                // Bounded poll on scrollbar readback until value changes and stabilizes.
                let deadline = CFAbsoluteTimeGetCurrent() + 0.25
                var lastVal = AXHelper.doubleAttribute(bar, kAXValueAttribute)
                var changedSeen = (beforePos != nil && lastVal != nil && abs(lastVal! - beforePos!) > 0.0001)
                var stableTicks = 0
                while CFAbsoluteTimeGetCurrent() < deadline {
                    usleep(20_000)
                    let cur = AXHelper.doubleAttribute(bar, kAXValueAttribute)
                    if let b = beforePos, let c = cur, abs(c - b) > 0.0001 {
                        changedSeen = true
                    }
                    if cur == lastVal {
                        stableTicks += 1
                        if changedSeen && stableTicks >= 2 {
                            break
                        }
                    } else {
                        lastVal = cur
                        stableTicks = 0
                    }
                }
                afterPos = lastVal
            } else {
                usleep(60_000)
            }

            var scrollPosition: ScrollPositionChange?
            var verification: ActionVerification = .unverified(reason: "synthetic_input", actualPreview: nil)
            if let b = beforePos, let a = afterPos {
                scrollPosition = ScrollPositionChange(axis: axis, before: b, after: a)
                let delta = a - b
                let expectedPositive = (direction == "down" || direction == "right")
                if abs(delta) > 0.0001 {
                    if (expectedPositive && delta > 0) || (!expectedPositive && delta < 0) {
                        verification = .verified(property: "scrollPosition")
                    } else {
                        verification = .unverified(reason: "scroll_direction_mismatch", actualPreview: nil)
                    }
                }
            }

            return try buildActionResponse(app: app, originalWindow: window, obs: obs, overlayState: overlayState) { _, effectiveWin, windowChanged in
                ActionMeta(
                    delivery: obs.restoreWindow ? "foreground" : "background",
                    path: "synthetic",
                    actionName: "scroll",
                    fallbackReason: nil,
                    targetWindowId: effectiveWin.id,
                    targetWindowIndex: effectiveWin.index,
                    scrollPosition: scrollPosition,
                    verification: self.finalizeVerification(verification, windowChanged: windowChanged)
                )
            }
        }
    }

    // MARK: - Drag

    private func handleDrag(params: [String: Any]) throws -> JSONValue {
        let reader = ParamReader(dict: params)
        let obs = try reader.parseObserveParams()
        let fromIdx = try reader.positiveInt("fromElementIndex")
        let toIdx = try reader.positiveInt("toElementIndex")
        let fromX = try reader.double("fromX")
        let fromY = try reader.double("fromY")
        let toX = try reader.double("toX")
        let toY = try reader.double("toY")

        let hasIndexes = (fromIdx != nil || toIdx != nil)
        let hasCoords = (fromX != nil || fromY != nil || toX != nil || toY != nil)
        if hasIndexes && hasCoords {
            throw HelperError(.invalidArgument, "Specify either element indexes or coordinates for drag, not both.")
        }

        let app = try treeEngine.resolveRunningApp(obs.app)
        var window = try treeEngine.resolveWindow(for: app, windowId: obs.windowId, windowIndex: obs.windowIndex)
        if !obs.restoreWindow {
            try assertWindowEligibleForBackgroundSynthetic(app: app, window: window, restoreWindow: false)
        }

        return try withWindowOverlay(app: app, window: window) { overlayState in
            window = prepareForegroundIfNeeded(app: app, window: window, restoreWindow: obs.restoreWindow)
            overlayState.window = window
            try assertWindowEligibleForBackgroundSynthetic(app: app, window: window, restoreWindow: obs.restoreWindow)

            let fromPt: CGPoint
            let toPt: CGPoint
            var sourceEl: AXUIElement?

            if let fi = fromIdx, let ti = toIdx {
                let fromEl = try treeEngine.lookupElement(pid: app.processIdentifier, window: window, elementIndex: fi)
                let toEl = try treeEngine.lookupElement(pid: app.processIdentifier, window: window, elementIndex: ti)
                sourceEl = fromEl
                fromPt = try windowLocalCenter(of: fromEl, in: window)
                toPt = try windowLocalCenter(of: toEl, in: window)
            } else if let fx = fromX, let fy = fromY, let tx = toX, let ty = toY {
                fromPt = CGPoint(x: fx, y: fy)
                toPt = CGPoint(x: tx, y: ty)
                try validateWindowLocalPoint(fromPt, in: window, label: "drag start coordinates")
                try validateWindowLocalPoint(toPt, in: window, label: "drag end coordinates")
                let fromScreenPt = CGPoint(x: window.frame.minX + fromPt.x, y: window.frame.minY + fromPt.y)
                sourceEl = AXHelper.elementAtPosition(
                    appElement: AXUIElementCreateApplication(app.processIdentifier),
                    screenPoint: fromScreenPt
                )
            } else {
                throw HelperError(.invalidArgument, "drag requires (fromElementIndex, toElementIndex) or (fromX, fromY, toX, toY).")
            }

            try Security.assertBackgroundDragAllowed(element: sourceEl, restoreWindow: obs.restoreWindow)
            let preWins = windowListSignature(for: app)
            try BackgroundInputTransport.sendDrag(
                app: app,
                window: window,
                from: fromPt,
                to: toPt,
                foreground: obs.restoreWindow,
                alreadyBroughtToForeground: obs.restoreWindow
            )

            pollUntil(timeoutSeconds: 0.08) { self.windowListSignature(for: app) != preWins }
            return try buildActionResponse(app: app, originalWindow: window, obs: obs, overlayState: overlayState) { _, effectiveWin, windowChanged in
                ActionMeta(
                    delivery: obs.restoreWindow ? "foreground" : "background",
                    path: "synthetic",
                    actionName: "drag",
                    fallbackReason: nil,
                    targetWindowId: effectiveWin.id,
                    targetWindowIndex: effectiveWin.index,
                    scrollPosition: nil,
                    verification: self.finalizeVerification(
                        .unverified(reason: "synthetic_input", actualPreview: nil),
                        windowChanged: windowChanged
                    )
                )
            }
        }
    }

    // MARK: - Type Text

    private func handleTypeText(params: [String: Any]) throws -> JSONValue {
        let reader = ParamReader(dict: params)
        let obs = try reader.parseObserveParams()
        let text = try reader.requiredString("text", allowEmpty: true)
        guard !text.isEmpty else {
            throw HelperError(.invalidArgument, "Parameter 'text' must be a non-empty string.")
        }
        let elementIndex = try reader.positiveInt("elementIndex")

        let app = try treeEngine.resolveRunningApp(obs.app)
        var window = try treeEngine.resolveWindow(for: app, windowId: obs.windowId, windowIndex: obs.windowIndex)
        let delivery = obs.restoreWindow ? "foreground" : "background"

        // Element-targeted AX insertion (no focus stealing)
        if let idx = elementIndex {
            let element = try treeEngine.lookupElement(pid: app.processIdentifier, window: window, elementIndex: idx)
            if AXHelper.boolAttribute(element, kAXEnabledAttribute) == false {
                throw HelperError(.elementNotEnabled, "Element \(idx) is disabled.")
            }
            try Security.assertSetValueAllowed(app: app, element: element)

            if AXHelper.attributeNames(element).contains("ChromeAXNodeId") {
                throw HelperError(
                    .valueNotSettable,
                    "Direct AX text insertion (typeText with elementIndex) is unsupported on Chromium/Electron web content (element \(idx)). Background-click element \(idx) first and call typeText or pasteText without elementIndex, or use setValue to replace the field value."
                )
            }

            return try withWindowOverlay(app: app, window: window) { overlayState in
                window = prepareForegroundIfNeeded(app: app, window: window, restoreWindow: obs.restoreWindow)
                overlayState.window = window

                let elAttrs = AXHelper.copyMultipleAttributes(
                    element,
                    [kAXRoleAttribute, kAXSubroleAttribute, kAXRoleDescriptionAttribute, "AXDOMIdentifier", kAXValueAttribute]
                )
                let role = AXHelper.extractString(elAttrs[kAXRoleAttribute])
                let subrole = AXHelper.extractString(elAttrs[kAXSubroleAttribute])
                let roleDesc = AXHelper.extractString(elAttrs[kAXRoleDescriptionAttribute])
                let domId = AXHelper.extractString(elAttrs["AXDOMIdentifier"])
                let isSecure = Security.isSecureTextElement(
                    role: role,
                    subrole: subrole,
                    roleDescription: roleDesc,
                    element: element,
                    domIdentifier: domId,
                    skipElementLookup: true
                )
                let beforeVal = isSecure ? nil : (AXHelper.extractString(elAttrs[kAXValueAttribute]) ?? "")
                let beforeRange = AXHelper.rangeAttribute(element, kAXSelectedTextRangeAttribute)

                let actionName: String
                if AXHelper.isAttributeSettable(element, kAXSelectedTextAttribute) {
                    let err = AXUIElementSetAttributeValue(element, kAXSelectedTextAttribute as CFString, text as CFString)
                    guard err == .success else {
                        throw HelperError(.valueNotSettable, "Failed to insert text via AXSelectedText on element \(idx) (error \(err.rawValue)).")
                    }
                    actionName = "AXReplaceSelection"
                } else if AXHelper.isAttributeSettable(element, kAXValueAttribute) {
                    if isSecure {
                        throw HelperError(
                            .valueNotSettable,
                            "Direct AXValue overwrite is refused on secure text field \(idx) because existing content cannot be read; click the field first and use typeText or pasteText without elementIndex."
                        )
                    }
                    let newValue = TextInsertionReadback.expectedValue(current: beforeVal ?? "", selection: beforeRange, inserting: text)
                    let err = AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, newValue as CFString)
                    guard err == .success else {
                        throw HelperError(.valueNotSettable, "Failed to update AXValue on element \(idx) (error \(err.rawValue)).")
                    }
                    actionName = "AXValue"
                } else {
                    throw HelperError(
                        .valueNotSettable,
                        "Element \(idx) does not support direct AX text insertion; click the field first and call typeText or pasteText without elementIndex."
                    )
                }

                let verification: ActionVerification
                if isSecure {
                    verification = .unverified(reason: "readback_unsupported", actualPreview: "[redacted]")
                } else if let before = beforeVal {
                    let expected = TextInsertionReadback.expectedValue(current: before, selection: beforeRange, inserting: text)
                    var observed: String? = nil
                    pollUntil(timeoutSeconds: 0.2) {
                        observed = AXHelper.stringAttribute(element, kAXValueAttribute)
                        guard let after = observed else { return false }
                        return after == expected || after.contains(text)
                    }
                    if let after = observed {
                        if after == expected || after.contains(text) {
                            verification = .verified(property: "value")
                        } else {
                            verification = .unverified(reason: "text_mismatch", actualPreview: String(after.prefix(500)))
                        }
                    } else {
                        verification = .unverified(reason: "readback_unsupported", actualPreview: nil)
                    }
                } else {
                    verification = .unverified(reason: "readback_unsupported", actualPreview: nil)
                }

                return try buildActionResponse(app: app, originalWindow: window, obs: obs, overlayState: overlayState) { _, effectiveWin, windowChanged in
                    ActionMeta(
                        delivery: delivery,
                        path: "accessibility",
                        actionName: actionName,
                        fallbackReason: nil,
                        targetWindowId: effectiveWin.id,
                        targetWindowIndex: effectiveWin.index,
                        scrollPosition: nil,
                        verification: self.finalizeVerification(verification, windowChanged: windowChanged)
                    )
                }
            }
        }

        // Synthetic keyboard typing to focused element: validate background eligibility first, then restore foreground if requested.
        if !obs.restoreWindow {
            try assertWindowEligibleForBackgroundSynthetic(app: app, window: window, restoreWindow: false)
        }

        return try withWindowOverlay(app: app, window: window) { overlayState in
            window = prepareForegroundIfNeeded(app: app, window: window, restoreWindow: obs.restoreWindow)
            overlayState.window = window
            try assertWindowEligibleForBackgroundSynthetic(app: app, window: window, restoreWindow: obs.restoreWindow)

            let preState = TextInsertionReadback.captureFocusedPreState(pid: app.processIdentifier)
            let events = try BackgroundInputTransport.makeUnicodeTextEvents(text)
            try BackgroundInputTransport.sendKeyEvents(
                app: app,
                window: window,
                events: events,
                delayMicros: 6_000,
                foreground: obs.restoreWindow,
                alreadyBroughtToForeground: obs.restoreWindow
            )

            let verification = TextInsertionReadback.settle(
                pre: preState,
                inserting: text,
                fallbackUnverifiedReason: "synthetic_input"
            )

            return try buildActionResponse(app: app, originalWindow: window, obs: obs, overlayState: overlayState) { _, effectiveWin, windowChanged in
                ActionMeta(
                    delivery: delivery,
                    path: "synthetic",
                    actionName: "typeText",
                    fallbackReason: nil,
                    targetWindowId: effectiveWin.id,
                    targetWindowIndex: effectiveWin.index,
                    scrollPosition: nil,
                    verification: self.finalizeVerification(verification, windowChanged: windowChanged)
                )
            }
        }
    }

    // MARK: - Press Key & Hotkey

    private func handlePressKey(params: [String: Any]) throws -> JSONValue {
        let reader = ParamReader(dict: params)
        let obs = try reader.parseObserveParams()
        let key = try reader.requiredString("key", allowEmpty: true)
        let allowSystemShortcut = try reader.bool("allowSystemShortcut") ?? false
        let mapped = try KeyMapping.parseSingleKey(key)
        try Security.assertShortcutAllowed(modifiers: [], normalizedKey: mapped.normalizedKey, allowSystemShortcut: allowSystemShortcut)

        let app = try treeEngine.resolveRunningApp(obs.app)
        var window = try treeEngine.resolveWindow(for: app, windowId: obs.windowId, windowIndex: obs.windowIndex)
        if !obs.restoreWindow {
            try assertWindowEligibleForBackgroundSynthetic(app: app, window: window, restoreWindow: false)
        }

        return try withWindowOverlay(app: app, window: window) { overlayState in
            window = prepareForegroundIfNeeded(app: app, window: window, restoreWindow: obs.restoreWindow)
            overlayState.window = window
            try assertWindowEligibleForBackgroundSynthetic(app: app, window: window, restoreWindow: obs.restoreWindow)

            let flags: CGEventFlags = mapped.shift ? .maskShift : []
            let events = try BackgroundInputTransport.makeKeyChordEvents(keyCode: mapped.keyCode, flags: flags)
            let preWins = windowListSignature(for: app)
            try BackgroundInputTransport.sendKeyEvents(
                app: app,
                window: window,
                events: events,
                delayMicros: 20_000,
                foreground: obs.restoreWindow,
                alreadyBroughtToForeground: obs.restoreWindow
            )
            pollUntil(timeoutSeconds: 0.06) { self.windowListSignature(for: app) != preWins }

            return try buildActionResponse(app: app, originalWindow: window, obs: obs, overlayState: overlayState) { _, effectiveWin, windowChanged in
                ActionMeta(
                    delivery: obs.restoreWindow ? "foreground" : "background",
                    path: "synthetic",
                    actionName: "pressKey",
                    fallbackReason: nil,
                    targetWindowId: effectiveWin.id,
                    targetWindowIndex: effectiveWin.index,
                    scrollPosition: nil,
                    verification: self.finalizeVerification(
                        .unverified(reason: "synthetic_input", actualPreview: nil),
                        windowChanged: windowChanged
                    )
                )
            }
        }
    }

    private func handleHotkey(params: [String: Any]) throws -> JSONValue {
        let reader = ParamReader(dict: params)
        let obs = try reader.parseObserveParams()
        let chordStr = try reader.requiredString("key")
        let allowSystemShortcut = try reader.bool("allowSystemShortcut") ?? false
        let chord = try KeyMapping.parseHotkey(chordStr)

        try Security.assertShortcutAllowed(
            modifiers: chord.modifiers,
            normalizedKey: chord.normalizedKey,
            allowSystemShortcut: allowSystemShortcut
        )

        let app = try treeEngine.resolveRunningApp(obs.app)
        var window = try treeEngine.resolveWindow(for: app, windowId: obs.windowId, windowIndex: obs.windowIndex)
        if !obs.restoreWindow {
            try assertWindowEligibleForBackgroundSynthetic(app: app, window: window, restoreWindow: false)
        }

        return try withWindowOverlay(app: app, window: window) { overlayState in
            window = prepareForegroundIfNeeded(app: app, window: window, restoreWindow: obs.restoreWindow)
            overlayState.window = window
            try assertWindowEligibleForBackgroundSynthetic(app: app, window: window, restoreWindow: obs.restoreWindow)

            let events = try BackgroundInputTransport.makeKeyChordEvents(keyCode: chord.keyCode, flags: chord.flags)
            let preWins = windowListSignature(for: app)
            try BackgroundInputTransport.sendKeyEvents(
                app: app,
                window: window,
                events: events,
                delayMicros: 20_000,
                foreground: obs.restoreWindow,
                alreadyBroughtToForeground: obs.restoreWindow
            )
            pollUntil(timeoutSeconds: 0.08) { self.windowListSignature(for: app) != preWins }

            return try buildActionResponse(app: app, originalWindow: window, obs: obs, overlayState: overlayState) { _, effectiveWin, windowChanged in
                ActionMeta(
                    delivery: obs.restoreWindow ? "foreground" : "background",
                    path: "synthetic",
                    actionName: "hotkey",
                    fallbackReason: nil,
                    targetWindowId: effectiveWin.id,
                    targetWindowIndex: effectiveWin.index,
                    scrollPosition: nil,
                    verification: self.finalizeVerification(
                        .unverified(reason: "synthetic_input", actualPreview: nil),
                        windowChanged: windowChanged
                    )
                )
            }
        }
    }

    // MARK: - Paste Text

    private struct SavedPasteboardItem {
        let entries: [(NSPasteboard.PasteboardType, Data)]
    }

    private struct SavedPasteboardSnapshot {
        let items: [SavedPasteboardItem]
        let hadOriginalItems: Bool
    }

    private static let transientPasteboardType = NSPasteboard.PasteboardType("org.nspasteboard.TransientType")
    private static let autoGeneratedPasteboardType = NSPasteboard.PasteboardType("org.nspasteboard.AutoGeneratedType")

    private func snapshotPasteboard(_ pb: NSPasteboard) -> SavedPasteboardSnapshot {
        guard let items = pb.pasteboardItems, !items.isEmpty else {
            return SavedPasteboardSnapshot(items: [], hadOriginalItems: false)
        }
        let saved: [SavedPasteboardItem] = items.map { item in
            var pairs: [(NSPasteboard.PasteboardType, Data)] = []
            for type in item.types {
                if let data = item.data(forType: type) {
                    pairs.append((type, data))
                } else if let str = item.string(forType: type), let data = str.data(using: .utf8) {
                    pairs.append((type, data))
                } else if let plist = item.propertyList(forType: type),
                          let data = try? PropertyListSerialization.data(fromPropertyList: plist, format: .binary, options: 0) {
                    pairs.append((type, data))
                }
            }
            return SavedPasteboardItem(entries: pairs)
        }
        return SavedPasteboardSnapshot(items: saved, hadOriginalItems: true)
    }

    private func restorePasteboard(_ pb: NSPasteboard, saved: SavedPasteboardSnapshot) {
        var restoredItems: [NSPasteboardItem] = []
        for s in saved.items where !s.entries.isEmpty {
            let item = NSPasteboardItem()
            for (type, data) in s.entries {
                item.setData(data, forType: type)
            }
            restoredItems.append(item)
        }

        if !restoredItems.isEmpty {
            pb.clearContents()
            pb.writeObjects(restoredItems)
            return
        }

        // Only clear contents when the clipboard was originally empty; avoid wiping un-snapshottable promised items.
        if !saved.hadOriginalItems {
            pb.clearContents()
        }
    }

    private func handlePasteText(params: [String: Any]) throws -> JSONValue {
        let reader = ParamReader(dict: params)
        let obs = try reader.parseObserveParams()
        let text = try reader.requiredString("text", allowEmpty: true)
        guard !text.isEmpty else {
            throw HelperError(.invalidArgument, "Parameter 'text' must be a non-empty string.")
        }
        guard text.utf8.count <= Self.maxClipboardUTF8Bytes else {
            throw HelperError(.invalidArgument, "pasteText payload exceeds 256 KB limit (\(text.utf8.count) bytes).")
        }

        let app = try treeEngine.resolveRunningApp(obs.app)
        var window = try treeEngine.resolveWindow(for: app, windowId: obs.windowId, windowIndex: obs.windowIndex)
        if !obs.restoreWindow {
            try assertWindowEligibleForBackgroundSynthetic(app: app, window: window, restoreWindow: false)
        }

        return try withWindowOverlay(app: app, window: window) { overlayState in
            window = prepareForegroundIfNeeded(app: app, window: window, restoreWindow: obs.restoreWindow)
            overlayState.window = window
            try assertWindowEligibleForBackgroundSynthetic(app: app, window: window, restoreWindow: obs.restoreWindow)

            let preState = TextInsertionReadback.captureFocusedPreState(pid: app.processIdentifier)

            // Resolve 'v' dynamically on the active macOS keyboard layout (supports Dvorak/AZERTY/QWERTZ/etc.).
            let pasteKeyCode = KeyMapping.keyCode(for: "v", preserveUppercaseShift: false)?.keyCode ?? 0x09

            // Scope clipboard overwrite strictly to paste + settle so the user's clipboard is restored
            // BEFORE `buildActionResponse` runs snapshot + screenshot.
            let verification: ActionVerification = try {
                let (savedSnapshot, ourChangeCount): (SavedPasteboardSnapshot, Int) = MainThread.sync {
                    let pb = NSPasteboard.general
                    let saved = self.snapshotPasteboard(pb)
                    let item = NSPasteboardItem()
                    item.setString(text, forType: .string)
                    item.setData(Data(), forType: Self.transientPasteboardType)
                    item.setData(Data(), forType: Self.autoGeneratedPasteboardType)
                    pb.clearContents()
                    pb.writeObjects([item])
                    return (saved, pb.changeCount)
                }

                defer {
                    MainThread.sync {
                        let pb = NSPasteboard.general
                        if pb.changeCount == ourChangeCount {
                            self.restorePasteboard(pb, saved: savedSnapshot)
                        }
                    }
                }

                let events = try BackgroundInputTransport.makeKeyChordEvents(keyCode: pasteKeyCode, flags: .maskCommand)
                try BackgroundInputTransport.sendKeyEvents(
                    app: app,
                    window: window,
                    events: events,
                    delayMicros: 20_000,
                    foreground: obs.restoreWindow,
                    alreadyBroughtToForeground: obs.restoreWindow
                )

                // When AX readback is unavailable (e.g., webviews, Electron, Terminal, or secure fields),
                // wait briefly so the target app finishes reading NSPasteboard.general before restoring it.
                if preState == nil || preState?.isSecure == true || preState?.currentValue == nil {
                    usleep(120_000)
                }

                return TextInsertionReadback.settle(
                    pre: preState,
                    inserting: text,
                    fallbackUnverifiedReason: "clipboard_paste"
                )
            }()

            return try buildActionResponse(app: app, originalWindow: window, obs: obs, overlayState: overlayState) { _, effectiveWin, windowChanged in
                ActionMeta(
                    delivery: obs.restoreWindow ? "foreground" : "background",
                    path: "clipboard",
                    actionName: "paste",
                    fallbackReason: nil,
                    targetWindowId: effectiveWin.id,
                    targetWindowIndex: effectiveWin.index,
                    scrollPosition: nil,
                    verification: self.finalizeVerification(verification, windowChanged: windowChanged)
                )
            }
        }
    }

    // MARK: - Set Value

    private enum SetValueCoercion {
        case boolean(Bool, preferCFBoolean: Bool)
        case number(Double, preferInt: Bool)
        case string(String)
    }

    private func parseBooleanValue(_ raw: String) -> Bool? {
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "true", "1", "yes", "on":
            return true
        case "false", "0", "no", "off":
            return false
        default:
            return nil
        }
    }

    private func coerceValueForElement(
        value: String,
        role: String,
        subrole: String?,
        existingRaw: CFTypeRef?
    ) throws -> SetValueCoercion {
        let isBoolRole = (role == kAXCheckBoxRole || role == kAXRadioButtonRole || role == "AXSwitch" || subrole == "AXSwitch")
        let existingIsCFBool = existingRaw.map { CFGetTypeID($0) == CFBooleanGetTypeID() } ?? false
        if isBoolRole || existingIsCFBool {
            guard let b = parseBooleanValue(value) else {
                throw HelperError(.invalidArgument, "Parameter 'value' ('\(value)') must be a boolean (true/false/1/0) for \(role).")
            }
            return .boolean(b, preferCFBoolean: existingIsCFBool)
        }

        let isNumericRole = (role == kAXSliderRole || role == "AXIncrementor" || role == "AXProgressIndicator" || role == kAXScrollBarRole)
        let existingIsNumber: Bool
        let existingIsIntNumber: Bool
        if let raw = existingRaw, CFGetTypeID(raw) == CFNumberGetTypeID() {
            existingIsNumber = true
            existingIsIntNumber = !CFNumberIsFloatType((raw as! CFNumber))
        } else {
            existingIsNumber = false
            existingIsIntNumber = false
        }

        if isNumericRole || existingIsNumber {
            let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
            guard let d = Double(trimmed), d.isFinite else {
                throw HelperError(.invalidArgument, "Parameter 'value' ('\(value)') must be a finite number for \(role).")
            }
            return .number(d, preferInt: existingIsIntNumber)
        }

        return .string(value)
    }

    private func applyCoercedValue(_ coercion: SetValueCoercion, to element: AXUIElement) -> Bool {
        switch coercion {
        case .boolean(let b, let preferCFBoolean):
            let primary: CFTypeRef = preferCFBoolean
                ? (b ? kCFBooleanTrue : kCFBooleanFalse)
                : NSNumber(value: b ? 1 : 0)
            let secondary: CFTypeRef = preferCFBoolean
                ? NSNumber(value: b ? 1 : 0)
                : (b ? kCFBooleanTrue : kCFBooleanFalse)
            if AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, primary) == .success {
                return true
            }
            return AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, secondary) == .success

        case .number(let d, let preferInt):
            let primary: CFTypeRef
            if preferInt, d >= Double(Int.min), d < Double(Int.max), let i = Int(exactly: d) {
                primary = NSNumber(value: i)
            } else {
                primary = NSNumber(value: d)
            }
            if AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, primary) == .success {
                return true
            }
            // Fallback to Double CFNumber if Int failed
            if preferInt {
                return AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, NSNumber(value: d)) == .success
            }
            return false

        case .string(let s):
            return AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, s as CFString) == .success
        }
    }

    private func verifySetValueReadback(
        element: AXUIElement,
        coercion: SetValueCoercion,
        rawRequested: String,
        isSecure: Bool
    ) -> ActionVerification {
        if isSecure {
            return .unverified(reason: "readback_unsupported", actualPreview: "[redacted]")
        }

        switch coercion {
        case .boolean(let expectedBool, _):
            var actualBool: Bool? = nil
            pollUntil(timeoutSeconds: 0.2) {
                actualBool = AXHelper.boolAttribute(element, kAXValueAttribute)
                return actualBool == expectedBool
            }
            guard let actual = actualBool else {
                return .unverified(reason: "readback_unsupported", actualPreview: nil)
            }
            return actual == expectedBool
                ? .verified(property: "value")
                : .unverified(reason: "value_mismatch", actualPreview: actual ? "true" : "false")

        case .number(let expectedNum, _):
            var actualNum: Double? = nil
            pollUntil(timeoutSeconds: 0.2) {
                actualNum = AXHelper.doubleAttribute(element, kAXValueAttribute)
                if let a = actualNum {
                    return abs(a - expectedNum) < 1e-4
                }
                return false
            }
            guard let actual = actualNum else {
                return .unverified(reason: "readback_unsupported", actualPreview: nil)
            }
            return abs(actual - expectedNum) < 1e-4
                ? .verified(property: "value")
                : .unverified(reason: "value_mismatch", actualPreview: String(actual))

        case .string(let expectedStr):
            var actualStr: String? = nil
            pollUntil(timeoutSeconds: 0.2) {
                actualStr = AXHelper.stringAttribute(element, kAXValueAttribute)
                return actualStr == expectedStr
            }
            guard let actual = actualStr else {
                return .unverified(reason: "readback_unsupported", actualPreview: nil)
            }
            if actual == expectedStr {
                return .verified(property: "value")
            }
            if actual.count >= 500 && actual.hasSuffix("...") && rawRequested.hasPrefix(String(actual.dropLast(3))) {
                return .unverified(reason: "readback_unsupported", actualPreview: actual)
            }
            return .unverified(reason: "value_mismatch", actualPreview: String(actual.prefix(500)))
        }
    }

    private func handleSetValue(params: [String: Any]) throws -> JSONValue {
        let reader = ParamReader(dict: params)
        let obs = try reader.parseObserveParams()
        guard let elementIndex = try reader.positiveInt("elementIndex") else {
            throw HelperError(.invalidArgument, "Missing required positive integer 'elementIndex'.")
        }
        let value = try reader.requiredString("value", allowEmpty: true)

        let app = try treeEngine.resolveRunningApp(obs.app)
        var window = try treeEngine.resolveWindow(for: app, windowId: obs.windowId, windowIndex: obs.windowIndex)
        let element = try treeEngine.lookupElement(pid: app.processIdentifier, window: window, elementIndex: elementIndex)

        if AXHelper.boolAttribute(element, kAXEnabledAttribute) == false {
            throw HelperError(.elementNotEnabled, "Element \(elementIndex) is disabled.")
        }
        try Security.assertSetValueAllowed(app: app, element: element)

        return try withWindowOverlay(app: app, window: window) { overlayState in
            window = prepareForegroundIfNeeded(app: app, window: window, restoreWindow: obs.restoreWindow)
            overlayState.window = window

            let elAttrs = AXHelper.copyMultipleAttributes(
                element,
                [kAXRoleAttribute, kAXSubroleAttribute, kAXRoleDescriptionAttribute, "AXDOMIdentifier", kAXValueAttribute]
            )
            let role = AXHelper.extractString(elAttrs[kAXRoleAttribute]) ?? ""
            let subrole = AXHelper.extractString(elAttrs[kAXSubroleAttribute])
            let roleDesc = AXHelper.extractString(elAttrs[kAXRoleDescriptionAttribute])
            let domId = AXHelper.extractString(elAttrs["AXDOMIdentifier"])
            let isSecure = Security.isSecureTextElement(
                role: role,
                subrole: subrole,
                roleDescription: roleDesc,
                element: element,
                domIdentifier: domId,
                skipElementLookup: true
            )
            let existingRaw: CFTypeRef? = isSecure ? nil : elAttrs[kAXValueAttribute]
            let coercion = try coerceValueForElement(value: value, role: role, subrole: subrole, existingRaw: existingRaw)

            var didSet = false
            if AXHelper.isAttributeSettable(element, kAXValueAttribute) {
                didSet = applyCoercedValue(coercion, to: element)
            }

            // Special handling for AXPopUpButton / select elements if AXValue is not directly settable
            if !didSet && Security.isPopupOrSelectElement(element) {
                let children = AXHelper.elementArrayAttribute(element, kAXChildrenAttribute)
                for child in children {
                    let menuItems = (AXHelper.stringAttribute(child, kAXRoleAttribute) == kAXMenuRole)
                        ? AXHelper.elementArrayAttribute(child, kAXChildrenAttribute)
                        : [child]
                    if let match = menuItems.first(where: {
                        AXHelper.stringAttribute($0, kAXTitleAttribute)?.caseInsensitiveCompare(value) == .orderedSame
                    }) {
                        if AXUIElementPerformAction(match, kAXPressAction as CFString) == .success {
                            didSet = true
                            break
                        }
                    }
                }
            }

            guard didSet else {
                throw HelperError(.valueNotSettable, "Element \(elementIndex) does not support setting AXValue.")
            }

            let verification = verifySetValueReadback(
                element: element,
                coercion: coercion,
                rawRequested: value,
                isSecure: isSecure
            )

            return try buildActionResponse(app: app, originalWindow: window, obs: obs, overlayState: overlayState) { _, effectiveWin, windowChanged in
                ActionMeta(
                    delivery: obs.restoreWindow ? "foreground" : "background",
                    path: "accessibility",
                    actionName: "setValue",
                    fallbackReason: nil,
                    targetWindowId: effectiveWin.id,
                    targetWindowIndex: effectiveWin.index,
                    scrollPosition: nil,
                    verification: self.finalizeVerification(verification, windowChanged: windowChanged)
                )
            }
        }
    }
}
