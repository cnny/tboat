import AppKit
import CoreGraphics
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

struct CapturedScreenshot {
    let base64: String
    let format: ScreenshotFormat
    let width: Int
    let height: Int
    let scale: Double
    let engine: String
    let windowId: CGWindowID

    func toScreenshotJSON() -> JSONValue {
        .object([
            "data": .string(base64),
            "format": .string(format.rawValue),
            "width": .int(width),
            "height": .int(height),
            "scale": .double(scale),
        ])
    }

    func toStatusJSON() -> JSONValue {
        .object([
            "state": .string("captured"),
            "metadata": .object([
                "engine": .string(engine),
                "windowId": .int(Int(windowId)),
            ]),
        ])
    }
}

private final class SCKResultBox: @unchecked Sendable {
    private let lock = NSLock()
    private var image: CGImage?
    private var contentWidth: Double?
    private var errorMessage: String?

    func set(image: CGImage?, contentWidth: Double?, errorMessage: String?) {
        lock.lock()
        self.image = image
        self.contentWidth = contentWidth
        self.errorMessage = errorMessage
        lock.unlock()
    }

    func get() -> (image: CGImage?, contentWidth: Double?, errorMessage: String?) {
        lock.lock()
        defer { lock.unlock() }
        return (image, contentWidth, errorMessage)
    }
}

enum ScreenshotCapture {
    private static let adaptiveMaxPayloadBytes = 900_000
    private static let adaptiveClampEdge = 1280.0
    private static let adaptiveStepDecay = 0.85
    private static let adaptiveScaleFloor = 0.25
    private static let adaptiveHardMinEdge = 64.0
    private static let jpegQuality = 0.8
    private static let sckTimeoutSeconds = 3.0

    static func capture(
        window: WindowInfoModel,
        params: ObserveParams
    ) throws -> (screenshot: JSONValue, status: JSONValue) {
        if params.noScreenshot {
            return (
                .null,
                .object([
                    "state": .string("skipped"),
                    "reason": .string("no_screenshot_flag"),
                ])
            )
        }

        if Permissions.isScreenLocked() {
            throw HelperError(.screenLocked, "Cannot capture screenshot while the macOS screen is locked.")
        }

        guard Permissions.isScreenRecordingGranted(prompt: false) else {
            return (
                .null,
                .object([
                    "state": .string("failed"),
                    "code": .string("screenshot_failed"),
                    "message": .string("Screen Recording permission is not granted for TBoat Computer Use."),
                ])
            )
        }

        guard let wid = window.id else {
            return (
                .null,
                .object([
                    "state": .string("failed"),
                    "code": .string("screenshot_failed"),
                    "message": .string("Target window does not expose a CGWindowID."),
                ])
            )
        }

        var rawImage: CGImage?
        var sckContentWidth: Double?
        var sckErrorMessage: String?
        var usedEngine = "unknown"

        // ScreenCaptureKit is the primary engine on macOS 14+; CGWindowListCreateImage is fallback-only
        // (macOS 13 or SCK error) because CGWindowListCreateImage is obsolete on macOS 14/15+.
        if #available(macOS 14.0, *) {
            let sckResult = captureViaScreenCaptureKit(windowID: wid)
            if let img = sckResult.image {
                rawImage = img
                sckContentWidth = sckResult.contentWidth
                usedEngine = "screenCaptureKit"
            } else {
                sckErrorMessage = sckResult.errorMessage
            }
        }

        if rawImage == nil {
            if let img = captureViaCGWindowList(windowID: wid) {
                rawImage = img
                usedEngine = "cgWindowList"
            }
        }

        guard let image = rawImage else {
            var message = "Failed to capture window image for windowId \(wid)."
            if let sckErr = sckErrorMessage, !sckErr.isEmpty {
                message += " ScreenCaptureKit error: \(sckErr)"
            }
            return (
                .null,
                .object([
                    "state": .string("failed"),
                    "code": .string("screenshot_failed"),
                    "message": .string(message),
                ])
            )
        }

        let backingScale = Double(DisplayGeometry.backingScaleFactor(for: window.frame))
        let effectiveWindowWidth: Double
        if window.frame.width > 0 {
            effectiveWindowWidth = Double(window.frame.width)
        } else if let sckW = sckContentWidth, sckW > 0 {
            effectiveWindowWidth = sckW
        } else {
            effectiveWindowWidth = max(1.0, Double(image.width) / max(1.0, backingScale))
        }

        do {
            let encoded = try encodeAdaptive(
                image: image,
                windowWidth: effectiveWindowWidth,
                format: params.screenshotFormat,
                maxScale: params.screenshotScale,
                maxEdge: params.screenshotMaxEdge
            )
            let captured = CapturedScreenshot(
                base64: encoded.data.base64EncodedString(),
                format: params.screenshotFormat,
                width: encoded.width,
                height: encoded.height,
                scale: encoded.scale,
                engine: usedEngine,
                windowId: wid
            )
            return (captured.toScreenshotJSON(), captured.toStatusJSON())
        } catch {
            return (
                .null,
                .object([
                    "state": .string("failed"),
                    "code": .string("screenshot_failed"),
                    "message": .string("Failed to encode screenshot: \(error.localizedDescription)"),
                ])
            )
        }
    }

    // MARK: - Capture Engines

    private static func captureViaCGWindowList(windowID: CGWindowID) -> CGImage? {
        guard let fn = PrivateAPIs.cgWindowListCreateImage else {
            return nil
        }
        // optionIncludingWindow = 0x8, boundsIgnoreFraming | bestResolution = 0x1 | 0x8 = 0x9
        let listOption: UInt32 = 0x8
        let imageOption: UInt32 = 0x9
        guard let unmanaged = fn(CGRect.null, listOption, windowID, imageOption) else {
            return nil
        }
        let img = unmanaged.takeRetainedValue()
        guard img.width > 0 && img.height > 0 else {
            return nil
        }
        return img
    }

    @available(macOS 14.0, *)
    private static func captureViaScreenCaptureKit(
        windowID: CGWindowID
    ) -> (image: CGImage?, contentWidth: Double?, errorMessage: String?) {
        let sem = DispatchSemaphore(value: 0)
        let box = SCKResultBox()

        let task = Task {
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
                guard let scWin = content.windows.first(where: { $0.windowID == windowID }) else {
                    box.set(
                        image: nil,
                        contentWidth: nil,
                        errorMessage: "Window \(windowID) not found in SCShareableContent."
                    )
                    sem.signal()
                    return
                }
                let filter = SCContentFilter(desktopIndependentWindow: scWin)
                let contentRect = (filter.contentRect.width > 0 && filter.contentRect.height > 0)
                    ? filter.contentRect
                    : scWin.frame
                let filterScale = CGFloat(filter.pointPixelScale)
                let pixelScale: CGFloat = filterScale >= 1.0
                    ? filterScale
                    : DisplayGeometry.backingScaleFactor(for: contentRect)

                let config = SCStreamConfiguration()
                config.ignoreShadowsSingleWindow = true
                config.captureResolution = .best
                config.colorSpaceName = CGColorSpace.sRGB
                config.shouldBeOpaque = true
                config.scalesToFit = true
                config.showsCursor = false
                config.width = max(1, Int(round(contentRect.width * pixelScale)))
                config.height = max(1, Int(round(contentRect.height * pixelScale)))

                let img = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
                guard img.width > 0 && img.height > 0 else {
                    box.set(image: nil, contentWidth: nil, errorMessage: "ScreenCaptureKit returned an empty image.")
                    sem.signal()
                    return
                }
                box.set(image: img, contentWidth: Double(contentRect.width), errorMessage: nil)
            } catch {
                box.set(image: nil, contentWidth: nil, errorMessage: error.localizedDescription)
            }
            sem.signal()
        }

        let waitRes = sem.wait(timeout: .now() + sckTimeoutSeconds)
        if waitRes == .timedOut {
            task.cancel()
            return (nil, nil, "ScreenCaptureKit timed out after \(sckTimeoutSeconds)s.")
        }
        return box.get()
    }

    // MARK: - Adaptive Encoding (900KB Budget)

    private struct EncodedResult {
        let data: Data
        let width: Int
        let height: Int
        let scale: Double
    }

    private static func encodeAdaptive(
        image: CGImage,
        windowWidth: Double,
        format: ScreenshotFormat,
        maxScale: Double?,
        maxEdge: Int?
    ) throws -> EncodedResult {
        let rawW = max(1, image.width)
        let rawH = max(1, image.height)
        let maxDim = max(1, max(rawW, rawH))
        let safeWindowWidth = max(1.0, windowWidth)

        // Compute explicit caller-requested scale/edge factor without clamping upward.
        var factor = 1.0
        if let requestedScale = maxScale {
            factor = min(1.0, (safeWindowWidth * requestedScale) / Double(rawW))
        }
        if let edge = maxEdge {
            factor = min(factor, Double(edge) / Double(maxDim))
        }
        let minPixelFactor = 1.0 / Double(maxDim)
        factor = max(minPixelFactor, min(1.0, factor))

        var current = try renderAndEncode(image: image, factor: factor, format: format)

        if current.data.count > adaptiveMaxPayloadBytes {
            // Phase 1: Clamp down toward adaptiveClampEdge (never scaling upward).
            let clampFactor = adaptiveClampEdge / Double(maxDim)
            if clampFactor < factor {
                let target = factor > adaptiveScaleFloor
                    ? max(adaptiveScaleFloor, clampFactor)
                    : max(minPixelFactor, clampFactor)
                if target < factor {
                    factor = target
                    current = try renderAndEncode(image: image, factor: factor, format: format)
                }
            }

            // Phase 2: Step-decay down toward adaptiveScaleFloor.
            while current.data.count > adaptiveMaxPayloadBytes && factor > adaptiveScaleFloor {
                let nextFactor = max(adaptiveScaleFloor, factor * adaptiveStepDecay)
                if abs(nextFactor - factor) < 0.001 {
                    break
                }
                factor = nextFactor
                current = try renderAndEncode(image: image, factor: factor, format: format)
            }

            // Phase 3: If payload still exceeds byte budget, continue decaying below 0.25 down to readable hard minimum.
            let hardMinFactor = max(minPixelFactor, min(adaptiveScaleFloor, adaptiveHardMinEdge / Double(maxDim)))
            while current.data.count > adaptiveMaxPayloadBytes && factor > hardMinFactor {
                let nextFactor = max(hardMinFactor, factor * adaptiveStepDecay)
                if abs(nextFactor - factor) < 0.001 {
                    break
                }
                factor = nextFactor
                current = try renderAndEncode(image: image, factor: factor, format: format)
            }
        }

        let effectiveScale = Double(current.width) / safeWindowWidth
        return EncodedResult(
            data: current.data,
            width: current.width,
            height: current.height,
            scale: effectiveScale
        )
    }

    private static func isOpaqueSRGB(_ image: CGImage) -> Bool {
        let isSRGB = (image.colorSpace?.name == CGColorSpace.sRGB)
        let alpha = image.alphaInfo
        let isOpaque = (alpha == .none || alpha == .noneSkipLast || alpha == .noneSkipFirst)
        return isSRGB && isOpaque
    }

    private static func renderAndEncode(
        image: CGImage,
        factor: Double,
        format: ScreenshotFormat
    ) throws -> (data: Data, width: Int, height: Int) {
        let targetW = max(1, Int(round(Double(image.width) * factor)))
        let targetH = max(1, Int(round(Double(image.height) * factor)))

        let finalImage: CGImage
        if targetW == image.width && targetH == image.height && isOpaqueSRGB(image) {
            finalImage = image
        } else {
            guard let colorSpace = CGColorSpace(name: CGColorSpace.sRGB),
                  let ctx = CGContext(
                      data: nil,
                      width: targetW,
                      height: targetH,
                      bitsPerComponent: 8,
                      bytesPerRow: 0,
                      space: colorSpace,
                      bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
                  )
            else {
                throw HelperError(.screenshotFailed, "Could not create CGBitmapContext for screenshot rendering.")
            }

            ctx.setFillColor(CGColor(gray: 1.0, alpha: 1.0))
            ctx.fill(CGRect(x: 0, y: 0, width: targetW, height: targetH))
            ctx.interpolationQuality = .high
            ctx.draw(image, in: CGRect(x: 0, y: 0, width: targetW, height: targetH))

            guard let rendered = ctx.makeImage() else {
                throw HelperError(.screenshotFailed, "Failed to render normalized screenshot image.")
            }
            finalImage = rendered
        }

        let data = NSMutableData()
        let uti: CFString = (format == .jpeg ? UTType.jpeg.identifier : UTType.png.identifier) as CFString
        guard let dest = CGImageDestinationCreateWithData(data as CFMutableData, uti, 1, nil) else {
            throw HelperError(.screenshotFailed, "Failed to create CGImageDestination.")
        }

        if format == .jpeg {
            let props = [kCGImageDestinationLossyCompressionQuality: jpegQuality] as CFDictionary
            CGImageDestinationAddImage(dest, finalImage, props)
        } else {
            CGImageDestinationAddImage(dest, finalImage, nil)
        }

        guard CGImageDestinationFinalize(dest) else {
            throw HelperError(.screenshotFailed, "Failed to finalize screenshot encoding.")
        }

        return (data as Data, targetW, targetH)
    }
}
