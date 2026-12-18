import CoreGraphics
import Foundation

/// Runs a closure synchronously on the main thread when required by AppKit / HIToolbox APIs.
/// Safe because the main thread runs `NSApplication.shared.run()` while RPCs execute on a background queue.
enum MainThread {
    static func sync<T>(_ work: () throws -> T) rethrows -> T {
        if Thread.isMainThread {
            return try work()
        }
        return try DispatchQueue.main.sync(execute: work)
    }
}

/// Live CoreGraphics display geometry and backing scale queries in Quartz global coordinates.
/// Avoids stale AppKit `NSScreen.screens` caches and duplicated Cocoa-to-Quartz coordinate conversions.
enum DisplayGeometry {
    struct DisplayInfo: Sendable {
        let id: CGDirectDisplayID
        let index: Int
        let bounds: CGRect
        let scaleFactor: CGFloat
    }

    static func activeDisplays() -> [DisplayInfo] {
        var displayCount: UInt32 = 0
        guard CGGetActiveDisplayList(0, nil, &displayCount) == .success, displayCount > 0 else {
            return []
        }

        var ids = [CGDirectDisplayID](repeating: 0, count: Int(displayCount))
        var actualCount: UInt32 = 0
        guard CGGetActiveDisplayList(displayCount, &ids, &actualCount) == .success, actualCount > 0 else {
            return []
        }

        var orderedIds = Array(ids.prefix(Int(actualCount)))
        let mainId = CGMainDisplayID()
        if let mainIdx = orderedIds.firstIndex(of: mainId), mainIdx != 0 {
            orderedIds.remove(at: mainIdx)
            orderedIds.insert(mainId, at: 0)
        }

        var out: [DisplayInfo] = []
        out.reserveCapacity(orderedIds.count)
        for (idx, displayId) in orderedIds.enumerated() {
            let bounds = CGDisplayBounds(displayId)
            let scale = backingScaleFactor(forDisplay: displayId, bounds: bounds)
            out.append(DisplayInfo(id: displayId, index: idx, bounds: bounds, scaleFactor: scale))
        }
        return out
    }

    static func bestDisplay(for quartzRect: CGRect) -> DisplayInfo? {
        let displays = activeDisplays()
        guard !displays.isEmpty else { return nil }
        guard !quartzRect.isNull, !quartzRect.isEmpty else { return nil }

        var best: DisplayInfo?
        var bestArea: CGFloat = 0
        for display in displays {
            let inter = quartzRect.intersection(display.bounds)
            if !inter.isNull && !inter.isEmpty {
                let area = inter.width * inter.height
                if area > bestArea {
                    bestArea = area
                    best = display
                }
            }
        }
        return best
    }

    static func screenIndex(for quartzRect: CGRect) -> Int? {
        bestDisplay(for: quartzRect)?.index
    }

    static func backingScaleFactor(for quartzRect: CGRect) -> CGFloat {
        if let matched = bestDisplay(for: quartzRect) {
            return max(1.0, matched.scaleFactor)
        }
        if let primary = activeDisplays().first {
            return max(1.0, primary.scaleFactor)
        }
        return 2.0
    }

    private static func backingScaleFactor(forDisplay id: CGDirectDisplayID, bounds: CGRect) -> CGFloat {
        if let mode = CGDisplayCopyDisplayMode(id) {
            if mode.width > 0 && mode.pixelWidth > 0 {
                let ratio = CGFloat(mode.pixelWidth) / CGFloat(mode.width)
                if ratio.isFinite && ratio >= 1.0 {
                    return ratio
                }
            }
            if bounds.width > 0 && mode.pixelWidth > 0 {
                let ratio = CGFloat(mode.pixelWidth) / bounds.width
                if ratio.isFinite && ratio >= 1.0 {
                    return ratio
                }
            }
        }
        return 1.0
    }
}
