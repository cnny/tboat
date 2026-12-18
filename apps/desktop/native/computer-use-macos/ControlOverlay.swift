import AppKit
import CoreGraphics
import Darwin
import Foundation
import QuartzCore

// MARK: - Browser Title & Label Formatter

enum ControlOverlayLabelFormatter {
    private struct BrowserDescriptor: Sendable {
        let bundleIdPrefixes: [String]
        let shortName: String
        let titleSuffixes: [String]
    }

    private static let browsers: [BrowserDescriptor] = [
        BrowserDescriptor(
            bundleIdPrefixes: ["com.google.chrome"],
            shortName: "Chrome",
            titleSuffixes: [
                "Google Chrome Canary",
                "Google Chrome Beta",
                "Google Chrome Dev",
                "Google Chrome",
            ]
        ),
        BrowserDescriptor(
            bundleIdPrefixes: ["org.chromium.chromium"],
            shortName: "Chromium",
            titleSuffixes: ["Chromium"]
        ),
        BrowserDescriptor(
            bundleIdPrefixes: ["com.microsoft.edgemac"],
            shortName: "Edge",
            titleSuffixes: [
                "Microsoft Edge Canary",
                "Microsoft Edge Beta",
                "Microsoft Edge Dev",
                "Microsoft Edge",
            ]
        ),
        BrowserDescriptor(
            bundleIdPrefixes: ["com.apple.safari"],
            shortName: "Safari",
            titleSuffixes: [
                "Safari Technology Preview",
                "Safari",
            ]
        ),
        BrowserDescriptor(
            bundleIdPrefixes: ["company.thebrowser.browser"],
            shortName: "Arc",
            titleSuffixes: ["Arc"]
        ),
        BrowserDescriptor(
            bundleIdPrefixes: ["com.brave.browser"],
            shortName: "Brave",
            titleSuffixes: [
                "Brave Browser",
                "Brave",
            ]
        ),
        BrowserDescriptor(
            bundleIdPrefixes: ["org.mozilla.firefox", "org.mozilla.nightly", "org.mozilla.firefoxdeveloperedition"],
            shortName: "Firefox",
            titleSuffixes: [
                "Firefox Developer Edition",
                "Firefox Nightly",
                "Mozilla Firefox",
                "Firefox",
            ]
        ),
        BrowserDescriptor(
            bundleIdPrefixes: ["com.vivaldi.vivaldi"],
            shortName: "Vivaldi",
            titleSuffixes: ["Vivaldi"]
        ),
        BrowserDescriptor(
            bundleIdPrefixes: ["com.operasoftware.opera"],
            shortName: "Opera",
            titleSuffixes: [
                "Opera GX",
                "Opera",
            ]
        ),
        BrowserDescriptor(
            bundleIdPrefixes: ["app.zen-browser.", "io.github.zen-browser."],
            shortName: "Zen",
            titleSuffixes: [
                "Zen Browser",
                "Zen",
            ]
        ),
    ]

    private static let titleSeparators = [" - ", " — ", " – ", " | "]

    static func format(appName: String, bundleId: String?, windowTitle: String?) -> String {
        let cleanApp = sanitize(appName)
        let fallbackApp = cleanApp.isEmpty ? "App" : cleanApp
        let cleanTitle = sanitize(windowTitle ?? "")

        if let browser = matchBrowser(bundleId: bundleId, appName: fallbackApp) {
            let tabTitle = stripBrowserSuffix(from: cleanTitle, suffixes: browser.titleSuffixes)
            if !tabTitle.isEmpty {
                return "\(tabTitle) (\(browser.shortName))"
            }
            return browser.shortName
        }

        guard !cleanTitle.isEmpty else {
            return fallbackApp
        }

        if cleanTitle.caseInsensitiveCompare(fallbackApp) == .orderedSame {
            return fallbackApp
        }

        let trimmedTitle = stripTrailingAppName(from: cleanTitle, appName: fallbackApp)
        if trimmedTitle.isEmpty || trimmedTitle.caseInsensitiveCompare(fallbackApp) == .orderedSame {
            return fallbackApp
        }
        return "\(fallbackApp) · \(trimmedTitle)"
    }

    private static func sanitize(_ raw: String) -> String {
        // Strip zero-width format characters (e.g. Microsoft Edge's U+200B inside "Microsoft\u{200B} Edge").
        let stripped = raw.replacingOccurrences(
            of: "[\u{200B}\u{200C}\u{200D}\u{200E}\u{200F}\u{FEFF}]",
            with: "",
            options: .regularExpression
        )
        return stripped.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func matchBrowser(bundleId: String?, appName: String) -> BrowserDescriptor? {
        if let bid = bundleId?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !bid.isEmpty {
            for browser in browsers {
                if browser.bundleIdPrefixes.contains(where: { bid == $0 || bid.hasPrefix($0) }) {
                    return browser
                }
            }
            if bid.contains("zen-browser") {
                return browsers.first(where: { $0.shortName == "Zen" })
            }
        }
        let lowerApp = appName.lowercased()
        for browser in browsers {
            if browser.titleSuffixes.contains(where: { $0.lowercased() == lowerApp }) {
                return browser
            }
        }
        return nil
    }

    private static func stripBrowserSuffix(from title: String, suffixes: [String]) -> String {
        guard !title.isEmpty else { return "" }

        for suffix in suffixes {
            if title.caseInsensitiveCompare(suffix) == .orderedSame {
                return ""
            }
            for sep in titleSeparators {
                let needle = sep + suffix
                guard let match = title.range(of: needle, options: [.caseInsensitive, .backwards]) else {
                    continue
                }
                let trailing = String(title[match.upperBound...])
                if isEmptyOrProfileSuffix(trailing) {
                    let prefix = String(title[..<match.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
                    return prefix
                }
            }
        }
        return title
    }

    private static func isEmptyOrProfileSuffix(_ trailing: String) -> Bool {
        if trailing.isEmpty {
            return true
        }
        // e.g. " - Work", " – Personal", " — Profile 1"
        for sep in titleSeparators {
            if trailing.hasPrefix(sep) {
                let rest = trailing.dropFirst(sep.count).trimmingCharacters(in: .whitespacesAndNewlines)
                if !rest.isEmpty && rest.count <= 64 {
                    return true
                }
            }
        }
        // e.g. " (Work)" or " [Profile 1]"
        let trimmed = trailing.trimmingCharacters(in: .whitespaces)
        if trimmed.count <= 64 {
            if (trimmed.hasPrefix("(") && trimmed.hasSuffix(")")) ||
               (trimmed.hasPrefix("[") && trimmed.hasSuffix("]")) {
                return true
            }
        }
        return false
    }

    private static func stripTrailingAppName(from title: String, appName: String) -> String {
        for sep in titleSeparators {
            let needle = sep + appName
            if let range = title.range(of: needle, options: [.caseInsensitive, .backwards]),
               range.upperBound == title.endIndex {
                return String(title[..<range.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }
        return title
    }
}

// MARK: - Zero-Focus-Stealing Overlay Panel

@MainActor
private final class NonActivatingOverlayPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }

    init() {
        super.init(
            contentRect: NSRect(x: 0, y: 0, width: 120, height: 120),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: true
        )
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        ignoresMouseEvents = true
        hidesOnDeactivate = false
        isReleasedWhenClosed = false
        animationBehavior = .none
        sharingType = .none
        isFloatingPanel = false
        becomesKeyOnlyIfNeeded = true
        collectionBehavior = [
            .canJoinAllSpaces,
            .fullScreenAuxiliary,
            .ignoresCycle,
            .stationary,
        ]
    }
}

// MARK: - Overlay Content View (Emerald Glow Border + Frosted Pill)

@MainActor
private final class ControlOverlayView: NSView {
    static let glowOutset: CGFloat = 6.0

    private static let cornerRadius: CGFloat = 10.0
    private static let borderWidth: CGFloat = 2.0
    private static let pillHeight: CGFloat = 26.0
    private static let maxPillWidth: CGFloat = 320.0
    private static let minPillWidth: CGFloat = 112.0
    private static let emeraldColor = NSColor(srgbRed: 16.0 / 255.0, green: 185.0 / 255.0, blue: 129.0 / 255.0, alpha: 1.0)
    private static let emeraldBrightColor = NSColor(srgbRed: 110.0 / 255.0, green: 231.0 / 255.0, blue: 183.0 / 255.0, alpha: 1.0)

    private static let borderPulseKey = "tboat.overlay.borderPulse"
    private static let dotPulseKey = "tboat.overlay.dotPulse"

    private let borderContainerLayer = CALayer()
    private let innerHaloLayer = CAShapeLayer()
    private let borderLayer = CAShapeLayer()

    private let pillShadowHost = NSView(frame: .zero)
    private let pillEffectView = NSVisualEffectView(frame: .zero)
    private let pillTintLayer = CALayer()
    private let dotLayer = CALayer()
    private let labelField = NSTextField(labelWithString: "")

    private var isPulseActive = false
    private var currentDisplayLabel = ""

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.backgroundColor = NSColor.clear.cgColor
        layer?.masksToBounds = false

        setupBorderLayers()
        setupPillViews()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    private func setupBorderLayers() {
        borderContainerLayer.masksToBounds = false
        borderContainerLayer.opacity = 0.88

        innerHaloLayer.fillColor = nil
        innerHaloLayer.strokeColor = Self.emeraldColor.withAlphaComponent(0.18).cgColor
        innerHaloLayer.lineWidth = 4.5
        borderContainerLayer.addSublayer(innerHaloLayer)

        borderLayer.fillColor = nil
        borderLayer.strokeColor = Self.emeraldColor.cgColor
        borderLayer.lineWidth = Self.borderWidth
        borderLayer.shadowColor = Self.emeraldColor.cgColor
        borderLayer.shadowOffset = .zero
        borderLayer.shadowRadius = 7.0
        borderLayer.shadowOpacity = 0.65
        borderContainerLayer.addSublayer(borderLayer)

        layer?.addSublayer(borderContainerLayer)
    }

    private func setupPillViews() {
        pillShadowHost.wantsLayer = true
        pillShadowHost.layer?.backgroundColor = NSColor.clear.cgColor
        pillShadowHost.layer?.masksToBounds = false
        pillShadowHost.layer?.shadowColor = NSColor.black.withAlphaComponent(0.42).cgColor
        pillShadowHost.layer?.shadowOffset = CGSize(width: 0, height: -2)
        pillShadowHost.layer?.shadowRadius = 8.0
        pillShadowHost.layer?.shadowOpacity = 1.0

        pillEffectView.material = .hudWindow
        pillEffectView.blendingMode = .behindWindow
        pillEffectView.state = .active
        pillEffectView.appearance = NSAppearance(named: .darkAqua)
        pillEffectView.wantsLayer = true
        pillEffectView.layer?.cornerRadius = Self.pillHeight / 2.0
        pillEffectView.layer?.cornerCurve = .continuous
        pillEffectView.layer?.masksToBounds = true
        pillEffectView.layer?.borderWidth = 1.0
        pillEffectView.layer?.borderColor = Self.emeraldColor.withAlphaComponent(0.58).cgColor

        pillTintLayer.backgroundColor = NSColor(
            srgbRed: 9.0 / 255.0,
            green: 18.0 / 255.0,
            blue: 16.0 / 255.0,
            alpha: 0.56
        ).cgColor
        pillEffectView.layer?.addSublayer(pillTintLayer)

        dotLayer.backgroundColor = Self.emeraldColor.cgColor
        dotLayer.cornerRadius = 3.0
        dotLayer.shadowColor = Self.emeraldColor.cgColor
        dotLayer.shadowOffset = .zero
        dotLayer.shadowRadius = 3.5
        dotLayer.shadowOpacity = 0.9
        pillEffectView.layer?.addSublayer(dotLayer)

        labelField.isEditable = false
        labelField.isSelectable = false
        labelField.isBordered = false
        labelField.drawsBackground = false
        labelField.lineBreakMode = .byTruncatingTail
        labelField.maximumNumberOfLines = 1
        labelField.usesSingleLineMode = true
        labelField.cell?.truncatesLastVisibleLine = true
        labelField.allowsDefaultTighteningForTruncation = true
        pillEffectView.addSubview(labelField)

        pillShadowHost.addSubview(pillEffectView)
        addSubview(pillShadowHost)
    }

    func updateLabel(_ displayLabel: String) {
        guard displayLabel != currentDisplayLabel else { return }
        currentDisplayLabel = displayLabel
        labelField.attributedStringValue = buildAttributedPillText(displayLabel)
    }

    func setActive(_ active: Bool) {
        guard active != isPulseActive else { return }
        isPulseActive = active

        if active {
            borderContainerLayer.opacity = 1.0
            let borderAnim = CABasicAnimation(keyPath: "opacity")
            borderAnim.fromValue = 1.0
            borderAnim.toValue = 0.56
            borderAnim.duration = 0.9
            borderAnim.autoreverses = true
            borderAnim.repeatCount = .infinity
            borderAnim.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            borderContainerLayer.add(borderAnim, forKey: Self.borderPulseKey)

            let dotAnim = CABasicAnimation(keyPath: "opacity")
            dotAnim.fromValue = 1.0
            dotAnim.toValue = 0.30
            dotAnim.duration = 0.75
            dotAnim.autoreverses = true
            dotAnim.repeatCount = .infinity
            dotAnim.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            dotLayer.add(dotAnim, forKey: Self.dotPulseKey)
        } else {
            borderContainerLayer.removeAnimation(forKey: Self.borderPulseKey)
            dotLayer.removeAnimation(forKey: Self.dotPulseKey)
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            borderContainerLayer.opacity = 0.86
            dotLayer.opacity = 1.0
            CATransaction.commit()
        }
    }

    func updateLayout(
        windowSize: CGSize,
        pillTopInView: CGFloat,
        backingScale: CGFloat
    ) {
        let scale = max(1.0, backingScale)
        let outset = Self.glowOutset
        let windowRect = CGRect(x: outset, y: outset, width: windowSize.width, height: windowSize.height)

        CATransaction.begin()
        CATransaction.setDisableActions(true)

        layer?.contentsScale = scale
        borderContainerLayer.contentsScale = scale
        innerHaloLayer.contentsScale = scale
        borderLayer.contentsScale = scale
        pillTintLayer.contentsScale = scale
        dotLayer.contentsScale = scale

        borderContainerLayer.frame = bounds
        innerHaloLayer.frame = bounds
        borderLayer.frame = bounds

        let borderRect = windowRect.insetBy(dx: Self.borderWidth / 2.0, dy: Self.borderWidth / 2.0)
        let effectiveRadius = min(Self.cornerRadius, min(borderRect.width, borderRect.height) / 2.0)
        borderLayer.path = CGPath(
            roundedRect: borderRect,
            cornerWidth: effectiveRadius,
            cornerHeight: effectiveRadius,
            transform: nil
        )

        let haloRect = windowRect.insetBy(dx: 2.5, dy: 2.5)
        if haloRect.width > 4 && haloRect.height > 4 {
            let haloRadius = max(0, min(Self.cornerRadius - 1.5, min(haloRect.width, haloRect.height) / 2.0))
            innerHaloLayer.path = CGPath(
                roundedRect: haloRect,
                cornerWidth: haloRadius,
                cornerHeight: haloRadius,
                transform: nil
            )
            innerHaloLayer.isHidden = false
        } else {
            innerHaloLayer.isHidden = true
        }

        // Compact frosted top-center pill, hidden gracefully on tiny thumbnails (< 110x64).
        if windowSize.width < 110 || windowSize.height < 64 {
            pillShadowHost.isHidden = true
        } else {
            pillShadowHost.isHidden = false
            let maxAllowedWidth = min(Self.maxPillWidth, max(Self.minPillWidth, windowSize.width - 24.0))
            let leftPad: CGFloat = 10.0
            let dotSize: CGFloat = 6.0
            let dotGap: CGFloat = 7.0
            let rightPad: CGFloat = 11.0
            let textSize = labelField.attributedStringValue.size()
            let desiredWidth = ceil(leftPad + dotSize + dotGap + textSize.width + rightPad + 2.0)
            let pillWidth = min(maxAllowedWidth, max(Self.minPillWidth, desiredWidth))

            let pillX = round(windowRect.midX - pillWidth / 2.0)
            let clampedPillTop = max(
                windowRect.minY + Self.pillHeight + 4.0,
                min(windowRect.maxY - 6.0, pillTopInView)
            )
            let pillY = round(clampedPillTop - Self.pillHeight)

            pillShadowHost.frame = CGRect(x: pillX, y: pillY, width: pillWidth, height: Self.pillHeight)
            pillEffectView.frame = pillShadowHost.bounds
            pillTintLayer.frame = pillEffectView.bounds

            dotLayer.frame = CGRect(
                x: leftPad,
                y: round((Self.pillHeight - dotSize) / 2.0),
                width: dotSize,
                height: dotSize
            )

            let textX = leftPad + dotSize + dotGap
            let textWidth = max(20.0, pillWidth - textX - rightPad)
            let textHeight = ceil(max(15.0, textSize.height))
            labelField.frame = CGRect(
                x: textX,
                y: round((Self.pillHeight - textHeight) / 2.0),
                width: textWidth,
                height: textHeight
            )
        }

        CATransaction.commit()
    }

    private func buildAttributedPillText(_ displayLabel: String) -> NSAttributedString {
        let result = NSMutableAttributedString()
        let sparkleFont = NSFont.systemFont(ofSize: 11.5, weight: .semibold)
        let brandFont = NSFont.systemFont(ofSize: 11.5, weight: .semibold)
        let sepFont = NSFont.systemFont(ofSize: 11.5, weight: .regular)
        let detailFont = NSFont.systemFont(ofSize: 11.5, weight: .medium)

        result.append(NSAttributedString(string: "✦ ", attributes: [
            .font: sparkleFont,
            .foregroundColor: Self.emeraldBrightColor,
        ]))
        result.append(NSAttributedString(string: "TBoat AI", attributes: [
            .font: brandFont,
            .foregroundColor: NSColor.white,
        ]))
        if !displayLabel.isEmpty {
            result.append(NSAttributedString(string: " · ", attributes: [
                .font: sepFont,
                .foregroundColor: NSColor.white.withAlphaComponent(0.45),
            ]))
            result.append(NSAttributedString(string: displayLabel, attributes: [
                .font: detailFont,
                .foregroundColor: NSColor(srgbRed: 241.0 / 255.0, green: 245.0 / 255.0, blue: 249.0 / 255.0, alpha: 0.96),
            ]))
        }
        return result
    }
}

// MARK: - Main-Actor Overlay Controller

@MainActor
private final class ControlOverlayRenderer {
    private struct TargetState {
        var pid: pid_t
        var windowID: CGWindowID
        var appName: String
        var bundleId: String?
        var windowTitle: String?
    }

    private struct OnScreenWindowGeometry {
        let quartzBounds: CGRect
        let layer: Int
        let ownerPid: pid_t
        let cgTitle: String?
    }

    private static let trackingIntervalSeconds: TimeInterval = 0.15
    private static let idleHoldSeconds: TimeInterval = 7.0
    private static let fadeOutSeconds: TimeInterval = 0.35

    private var panel: NonActivatingOverlayPanel?
    private var overlayView: ControlOverlayView?
    private var isEnabled: Bool
    private var inFlightCount: Int = 0
    private var currentTarget: TargetState?
    private var trackingTimer: Timer?
    private var idleHoldTimer: Timer?
    private var fadeGeneration: UInt64 = 0

    init(initialEnabled: Bool) {
        self.isEnabled = initialEnabled
    }

    func setEnabled(_ enabled: Bool) {
        isEnabled = enabled
        if !enabled {
            hideImmediately()
        }
    }

    func beginAction(
        pid: pid_t,
        windowID: CGWindowID?,
        appName: String,
        bundleId: String?,
        windowTitle: String?
    ) {
        guard isEnabled else {
            hideImmediately()
            return
        }

        fadeGeneration &+= 1
        invalidateIdleHoldTimer()
        inFlightCount += 1

        guard let wid = windowID else { return }

        currentTarget = TargetState(
            pid: pid,
            windowID: wid,
            appName: appName,
            bundleId: bundleId,
            windowTitle: windowTitle
        )

        ensurePanelCreated()
        cancelFadeAnimationIfNeeded()
        updateViewLabelAndActiveState()
        syncPanelWithTargetWindow()
        ensureTrackingTimerRunning()
    }

    func endAction(
        pid: pid_t,
        windowID: CGWindowID?,
        appName: String,
        bundleId: String?,
        windowTitle: String?
    ) {
        inFlightCount = max(0, inFlightCount - 1)

        guard isEnabled else {
            hideImmediately()
            return
        }

        if let wid = windowID {
            currentTarget = TargetState(
                pid: pid,
                windowID: wid,
                appName: appName,
                bundleId: bundleId,
                windowTitle: windowTitle
            )
            ensurePanelCreated()
            updateViewLabelAndActiveState()
            syncPanelWithTargetWindow()
            ensureTrackingTimerRunning()
        } else if currentTarget != nil {
            overlayView?.setActive(inFlightCount > 0)
        }

        if inFlightCount == 0 && currentTarget != nil {
            scheduleIdleHoldTimer()
        }
    }

    func hideImmediately() {
        fadeGeneration &+= 1
        inFlightCount = 0
        invalidateIdleHoldTimer()
        invalidateTrackingTimer()
        currentTarget = nil
        overlayView?.setActive(false)
        if let panel = panel {
            cancelFadeAnimationIfNeeded()
            panel.orderOut(nil)
        }
    }

    private func ensurePanelCreated() {
        if panel != nil { return }
        let p = NonActivatingOverlayPanel()
        let view = ControlOverlayView(frame: NSRect(x: 0, y: 0, width: 120, height: 120))
        view.autoresizingMask = [.width, .height]
        p.contentView = view
        panel = p
        overlayView = view
    }

    private func cancelFadeAnimationIfNeeded() {
        guard let panel = panel else { return }
        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = 0
            panel.animator().alphaValue = 1.0
        }
        panel.alphaValue = 1.0
    }

    private func updateViewLabelAndActiveState() {
        guard let target = currentTarget, let view = overlayView else { return }
        let label = ControlOverlayLabelFormatter.format(
            appName: target.appName,
            bundleId: target.bundleId,
            windowTitle: target.windowTitle
        )
        view.updateLabel(label)
        view.setActive(inFlightCount > 0)
    }

    private func ensureTrackingTimerRunning() {
        guard trackingTimer == nil else { return }
        let timer = Timer(timeInterval: Self.trackingIntervalSeconds, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.onTrackingTick()
            }
        }
        RunLoop.main.add(timer, forMode: .common)
        trackingTimer = timer
    }

    private func invalidateTrackingTimer() {
        trackingTimer?.invalidate()
        trackingTimer = nil
    }

    private func scheduleIdleHoldTimer() {
        invalidateIdleHoldTimer()
        let timer = Timer(timeInterval: Self.idleHoldSeconds, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.onIdleHoldExpired()
            }
        }
        RunLoop.main.add(timer, forMode: .common)
        idleHoldTimer = timer
    }

    private func invalidateIdleHoldTimer() {
        idleHoldTimer?.invalidate()
        idleHoldTimer = nil
    }

    private func onTrackingTick() {
        guard isEnabled, let target = currentTarget else {
            hideImmediately()
            return
        }
        guard Self.isPidAlive(target.pid) else {
            hideImmediately()
            return
        }
        syncPanelWithTargetWindow()
    }

    private func onIdleHoldExpired() {
        invalidateIdleHoldTimer()
        guard inFlightCount == 0 else { return }
        beginFadeOutAndHide()
    }

    private func beginFadeOutAndHide() {
        let gen = fadeGeneration
        guard let panel = panel, panel.isVisible else {
            finishHide()
            return
        }

        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = Self.fadeOutSeconds
            ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
            panel.animator().alphaValue = 0.0
        }, completionHandler: { [weak self] in
            let complete: @Sendable () -> Void = {
                MainActor.assumeIsolated {
                    guard let self = self, self.fadeGeneration == gen else { return }
                    self.finishHide()
                }
            }
            if Thread.isMainThread {
                complete()
            } else {
                DispatchQueue.main.async(execute: complete)
            }
        })
    }

    private func finishHide() {
        invalidateIdleHoldTimer()
        invalidateTrackingTimer()
        currentTarget = nil
        overlayView?.setActive(false)
        if let panel = panel {
            panel.orderOut(nil)
            panel.alphaValue = 1.0
        }
    }

    private func syncPanelWithTargetWindow() {
        guard isEnabled, var target = currentTarget, let panel = panel, let view = overlayView else {
            panel?.orderOut(nil)
            return
        }

        guard let geom = Self.queryOnScreenWindowGeometry(windowID: target.windowID, expectedPid: target.pid) else {
            // Window is minimized, hidden, closed, or on another Space -> hide immediately (no disembodied glow).
            panel.orderOut(nil)
            return
        }

        // Refresh pill title live if CGWindowName updated (e.g. page load or tab switch during idle hold).
        if let liveTitle = geom.cgTitle?.trimmingCharacters(in: .whitespacesAndNewlines),
           !liveTitle.isEmpty,
           liveTitle != target.windowTitle {
            target.windowTitle = liveTitle
            currentTarget = target
            updateViewLabelAndActiveState()
        }

        // Convert Quartz global coordinates (top-left origin of primary display) -> Cocoa global coordinates (bottom-left origin).
        let primaryHeight = CGDisplayBounds(CGMainDisplayID()).height
        let cocoaWindowRect = NSRect(
            x: geom.quartzBounds.origin.x,
            y: primaryHeight - geom.quartzBounds.maxY,
            width: geom.quartzBounds.width,
            height: geom.quartzBounds.height
        )
        let outset = ControlOverlayView.glowOutset
        let panelFrame = cocoaWindowRect.insetBy(dx: -outset, dy: -outset)

        let targetScreen = Self.bestScreen(for: cocoaWindowRect)
        let visibleMaxY = targetScreen?.visibleFrame.maxY ?? cocoaWindowRect.maxY
        let pillTopGlobal = min(cocoaWindowRect.maxY - 8.0, visibleMaxY - 6.0)
        let pillTopInView = pillTopGlobal - panelFrame.origin.y
        let backingScale = targetScreen?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2.0

        if !Self.rectsNearlyEqual(panel.frame, panelFrame) {
            panel.setFrame(panelFrame, display: false)
        }
        view.frame = NSRect(origin: .zero, size: panelFrame.size)
        view.updateLayout(
            windowSize: cocoaWindowRect.size,
            pillTopInView: pillTopInView,
            backingScale: backingScale
        )

        let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier
        if frontPid == target.pid {
            // macOS WindowServer prevents an inactive accessory app's layer-0 window from ordering
            // above the active frontmost app's layer-0 windows, even via SLSOrderWindow. Using
            // targetLayer + 1 (e.g. layer 1, still below floating panels at layer 3) keeps this
            // non-activating panel cleanly above the active target window without stealing focus.
            let frontLevel = NSWindow.Level(rawValue: geom.layer + 1)
            if panel.level != frontLevel {
                panel.level = frontLevel
            }
            if !panel.isVisible {
                panel.alphaValue = 1.0
            }
            panel.orderFront(nil)
            return
        }

        let targetLevel = NSWindow.Level(rawValue: geom.layer)
        let levelDecreased = panel.level.rawValue > targetLevel.rawValue
        if panel.level != targetLevel {
            panel.level = targetLevel
        }

        // Zero-flash ordering: materialize at the back of targetLayer first when hidden or lowering
        // level, then place directly above targetWindowID via SkyLight SLSOrderWindow so TBoat and
        // the frontmost application stay cleanly above both.
        if !panel.isVisible || levelDecreased {
            panel.alphaValue = 1.0
            panel.orderBack(nil)
        }

        var orderedAboveTarget = false
        let ownWid = panel.windowNumber
        if ownWid > 0,
           let getCid = PrivateAPIs.slsMainConnectionID,
           let orderWindow = PrivateAPIs.slsOrderWindow {
            let cid = getCid()
            let err = orderWindow(cid, UInt32(ownWid), 1 /* kCGSOrderAbove */, target.windowID)
            orderedAboveTarget = (err == 0)
        }

        if !orderedAboveTarget {
            // Never bleed above TBoat or other foreground windows if cross-process ordering is unavailable.
            panel.orderOut(nil)
        }
    }

    private static func queryOnScreenWindowGeometry(
        windowID: CGWindowID,
        expectedPid: pid_t
    ) -> OnScreenWindowGeometry? {
        guard let list = CGWindowListCopyWindowInfo(
            [.optionOnScreenOnly, .excludeDesktopElements],
            kCGNullWindowID
        ) as? [[String: Any]] else {
            return nil
        }

        for info in list {
            guard let wid = (info[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
                  wid == windowID
            else {
                continue
            }
            let pid = (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? 0
            if expectedPid > 0 && pid != expectedPid {
                return nil
            }
            let alpha = (info[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
            if alpha <= 0 {
                return nil
            }
            var rect = CGRect.zero
            if let bd = info[kCGWindowBounds as String] as? NSDictionary {
                CGRectMakeWithDictionaryRepresentation(bd, &rect)
            }
            guard rect.width >= 48, rect.height >= 48 else {
                return nil
            }
            let layer = (info[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
            let title = info[kCGWindowName as String] as? String
            return OnScreenWindowGeometry(
                quartzBounds: rect,
                layer: layer,
                ownerPid: pid,
                cgTitle: title
            )
        }
        return nil
    }

    private static func bestScreen(for cocoaRect: NSRect) -> NSScreen? {
        let screens = NSScreen.screens
        guard !screens.isEmpty else { return NSScreen.main }

        var best: NSScreen?
        var bestArea: CGFloat = 0
        for screen in screens {
            let inter = cocoaRect.intersection(screen.frame)
            if !inter.isNull && !inter.isEmpty {
                let area = inter.width * inter.height
                if area > bestArea {
                    bestArea = area
                    best = screen
                }
            }
        }
        return best ?? NSScreen.main ?? screens.first
    }

    private static func rectsNearlyEqual(_ a: NSRect, _ b: NSRect) -> Bool {
        abs(a.origin.x - b.origin.x) < 0.25 &&
        abs(a.origin.y - b.origin.y) < 0.25 &&
        abs(a.size.width - b.size.width) < 0.25 &&
        abs(a.size.height - b.size.height) < 0.25
    }

    private static func isPidAlive(_ pid: pid_t) -> Bool {
        if kill(pid, 0) == 0 {
            return true
        }
        return errno != ESRCH
    }
}

// MARK: - Thread-Safe Public Facade

final class ControlOverlay: @unchecked Sendable {
    static let shared = ControlOverlay()

    private let lock = NSLock()
    private var enabledFlag: Bool
    private var rendererStorage: ControlOverlayRenderer?

    private init() {
        let envVal = ProcessInfo.processInfo.environment["TBOAT_COMPUTER_OVERLAY_ENABLED"]
        self.enabledFlag = (envVal != "0")
    }

    var isEnabled: Bool {
        lock.lock()
        defer { lock.unlock() }
        return enabledFlag
    }

    @discardableResult
    func setEnabled(_ enabled: Bool) -> Bool {
        lock.lock()
        enabledFlag = enabled
        lock.unlock()

        onMain { [self] in
            let renderer = self.ensureRendererOnMain(initialEnabled: enabled)
            renderer.setEnabled(enabled)
        }
        return enabled
    }

    func beginAction(
        pid: pid_t,
        windowID: CGWindowID?,
        appName: String,
        bundleId: String?,
        windowTitle: String?
    ) {
        guard isEnabled else { return }
        onMain { [self] in
            let renderer = self.ensureRendererOnMain(initialEnabled: self.isEnabled)
            renderer.beginAction(
                pid: pid,
                windowID: windowID,
                appName: appName,
                bundleId: bundleId,
                windowTitle: windowTitle
            )
        }
    }

    func endAction(
        pid: pid_t,
        windowID: CGWindowID?,
        appName: String,
        bundleId: String?,
        windowTitle: String?
    ) {
        onMain { [self] in
            guard let renderer = self.rendererStorage else { return }
            renderer.endAction(
                pid: pid,
                windowID: windowID,
                appName: appName,
                bundleId: bundleId,
                windowTitle: windowTitle
            )
        }
    }

    func hideImmediately() {
        onMain { [self] in
            self.hideImmediatelyOnMain()
        }
    }

    @MainActor
    func hideImmediatelyOnMain() {
        rendererStorage?.hideImmediately()
    }

    @MainActor
    private func ensureRendererOnMain(initialEnabled: Bool) -> ControlOverlayRenderer {
        if let existing = rendererStorage {
            return existing
        }
        let created = ControlOverlayRenderer(initialEnabled: initialEnabled)
        rendererStorage = created
        return created
    }

    private func onMain(_ work: @escaping @MainActor @Sendable () -> Void) {
        if Thread.isMainThread {
            MainActor.assumeIsolated {
                work()
            }
        } else {
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    work()
                }
            }
        }
    }
}
