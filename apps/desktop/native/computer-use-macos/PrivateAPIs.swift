import ApplicationServices
import CoreGraphics
import Darwin
import Foundation

/// Exact C-ABI layout matching Carbon `ProcessSerialNumber` (8 bytes) without triggering SDK deprecation warnings.
struct LegacyProcessSerialNumber {
    var highLongOfPSN: UInt32 = 0
    var lowLongOfPSN: UInt32 = 0
}

@_silgen_name("_NSGetEnviron")
func tboatGetEnvironPtr() -> UnsafeMutablePointer<UnsafeMutablePointer<UnsafeMutablePointer<CChar>?>?>

enum PrivateAPIs {
    typealias RespGetFn = @convention(c) (pid_t) -> pid_t
    typealias RespDisclaimFn = @convention(c) (UnsafeMutablePointer<posix_spawnattr_t?>, Int32) -> Int32
    typealias CGEventSetWindowLocationFn = @convention(c) (CGEvent, CGPoint) -> Void
    typealias SLPSPostEventRecordToFn = @convention(c) (UnsafeMutableRawPointer, UnsafeMutablePointer<UInt8>) -> OSStatus
    typealias GetProcessForPIDFn = @convention(c) (pid_t, UnsafeMutableRawPointer) -> OSStatus
    typealias AXUIElementGetWindowFn = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError
    typealias AXUIElementCreateWithRemoteTokenFn = @convention(c) (CFData) -> Unmanaged<AXUIElement>?
    typealias SLSMainConnectionIDFn = @convention(c) () -> Int32
    typealias SLSOrderWindowFn = @convention(c) (Int32, UInt32, Int32, UInt32) -> Int32
    typealias SLSCopySpacesForWindowsFn = @convention(c) (Int32, Int32, CFArray) -> Unmanaged<CFArray>?
    typealias CGWindowListCreateImageFn = @convention(c) (CGRect, UInt32, CGWindowID, UInt32) -> Unmanaged<CGImage>?

    private struct LibraryHandle: @unchecked Sendable {
        let raw: UnsafeMutableRawPointer?

        init(path: String) {
            self.raw = dlopen(path, RTLD_LAZY)
        }
    }

    private static let skyLightHandle = LibraryHandle(
        path: "/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight"
    )

    private static let appServicesHandle = LibraryHandle(
        path: "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices"
    )

    private static let coreGraphicsHandle = LibraryHandle(
        path: "/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics"
    )

    private static func resolveSymbol<T>(_ name: String, handles: [LibraryHandle]) -> T? {
        for handle in handles {
            if let sym = dlsym(handle.raw, name) {
                return unsafeBitCast(sym, to: T.self)
            }
        }
        let rtldDefault = UnsafeMutableRawPointer(bitPattern: -2)
        if let sym = dlsym(rtldDefault, name) {
            return unsafeBitCast(sym, to: T.self)
        }
        return nil
    }

    static let responsibilityGetPidResponsibleForPid: RespGetFn? = resolveSymbol(
        "responsibility_get_pid_responsible_for_pid",
        handles: []
    )

    static let responsibilitySpawnattrsSetdisclaim: RespDisclaimFn? = resolveSymbol(
        "responsibility_spawnattrs_setdisclaim",
        handles: []
    )

    static let cgEventSetWindowLocation: CGEventSetWindowLocationFn? = resolveSymbol(
        "CGEventSetWindowLocation",
        handles: [skyLightHandle, coreGraphicsHandle]
    )

    static let slpsPostEventRecordTo: SLPSPostEventRecordToFn? = resolveSymbol(
        "SLPSPostEventRecordTo",
        handles: [skyLightHandle]
    )

    static let getProcessForPID: GetProcessForPIDFn? = resolveSymbol(
        "GetProcessForPID",
        handles: [appServicesHandle]
    )

    static let axUIElementGetWindow: AXUIElementGetWindowFn? = resolveSymbol(
        "_AXUIElementGetWindow",
        handles: [appServicesHandle]
    )

    static let axUIElementCreateWithRemoteToken: AXUIElementCreateWithRemoteTokenFn? = resolveSymbol(
        "_AXUIElementCreateWithRemoteToken",
        handles: [appServicesHandle]
    )

    static let slsMainConnectionID: SLSMainConnectionIDFn? = resolveSymbol(
        "SLSMainConnectionID",
        handles: [skyLightHandle]
    )

    static let slsOrderWindow: SLSOrderWindowFn? = resolveSymbol(
        "SLSOrderWindow",
        handles: [skyLightHandle]
    )

    static let slsCopySpacesForWindows: SLSCopySpacesForWindowsFn? = resolveSymbol(
        "SLSCopySpacesForWindows",
        handles: [skyLightHandle]
    )

    static let cgWindowListCreateImage: CGWindowListCreateImageFn? = resolveSymbol(
        "CGWindowListCreateImage",
        handles: [coreGraphicsHandle]
    )

    /// Undocumented CGEventField `kCGEventWindowNumber` (0x33 = 51).
    static let cgEventWindowNumberField = CGEventField(rawValue: 51)!

    static var isBackgroundInputAvailable: Bool {
        cgEventSetWindowLocation != nil && slpsPostEventRecordTo != nil && getProcessForPID != nil
    }

    static var isRemoteAccessibilityAvailable: Bool {
        axUIElementCreateWithRemoteToken != nil && axUIElementGetWindow != nil
    }

    static var isScreenCaptureKitAvailable: Bool {
        if #available(macOS 14.0, *) {
            return true
        }
        return false
    }

    static func windowID(for element: AXUIElement) -> CGWindowID? {
        guard let fn = axUIElementGetWindow else { return nil }
        var wid: CGWindowID = 0
        let err = fn(element, &wid)
        guard err == .success, wid != 0 else { return nil }
        return wid
    }
}

enum WindowSpaces {
    /// Returns the subset of `windowIDs` confirmed to belong to at least one macOS Space.
    static func windowsInAnySpace(_ windowIDs: [CGWindowID]) -> Set<CGWindowID> {
        guard let getCid = PrivateAPIs.slsMainConnectionID,
              let copySpaces = PrivateAPIs.slsCopySpacesForWindows,
              !windowIDs.isEmpty
        else {
            return Set(windowIDs)
        }

        let cid = getCid()
        var found = Set<CGWindowID>()
        let allSpacesMask: Int32 = 0x7 // kCGSAllSpacesMask

        for wid in windowIDs {
            let cfArray = [NSNumber(value: wid)] as CFArray
            if let unmanaged = copySpaces(cid, allSpacesMask, cfArray) {
                let spaces = unmanaged.takeRetainedValue()
                if CFArrayGetCount(spaces) > 0 {
                    found.insert(wid)
                }
            }
        }
        return found
    }
}

enum RemoteAccessibilityWindows {
    private static let cocoaRemoteTag: UInt32 = 0x636f636f // 'coco'
    private static let maxElementID: Int64 = 20_000 // 0x4e20
    private static let scanBudgetSeconds: Double = 0.5

    /// Probes remote AXUIElement tokens (20-byte `'coco'` layout) to discover windows on other Spaces.
    static func findWindows(pid: pid_t, wantedWindowIDs: Set<CGWindowID>) -> [CGWindowID: AXUIElement] {
        guard !wantedWindowIDs.isEmpty,
              let createRemote = PrivateAPIs.axUIElementCreateWithRemoteToken,
              let getWindow = PrivateAPIs.axUIElementGetWindow
        else {
            return [:]
        }

        var result: [CGWindowID: AXUIElement] = [:]
        var remaining = wantedWindowIDs
        let deadline = CFAbsoluteTimeGetCurrent() + scanBudgetSeconds

        var tokenBytes = [UInt8](repeating: 0, count: 20)
        var pidLE = Int32(pid).littleEndian
        withUnsafeBytes(of: &pidLE) { raw in
            for i in 0..<4 { tokenBytes[i] = raw[i] }
        }
        // Bytes 4..7 remain 0 (Int32(0)).
        var tagLE = cocoaRemoteTag.littleEndian
        withUnsafeBytes(of: &tagLE) { raw in
            for i in 0..<4 { tokenBytes[8 + i] = raw[i] }
        }

        for elementID in 0..<maxElementID {
            if remaining.isEmpty || CFAbsoluteTimeGetCurrent() >= deadline {
                break
            }

            var idLE = elementID.littleEndian
            withUnsafeBytes(of: &idLE) { raw in
                for i in 0..<8 { tokenBytes[12 + i] = raw[i] }
            }

            let cfData = tokenBytes.withUnsafeBufferPointer { ptr -> CFData? in
                guard let base = ptr.baseAddress else { return nil }
                return CFDataCreate(kCFAllocatorDefault, base, 20)
            }
            guard let data = cfData,
                  let unmanagedEl = createRemote(data)
            else {
                continue
            }

            let element = unmanagedEl.takeRetainedValue()
            AXUIElementSetMessagingTimeout(element, 0.2)
            var roleValue: CFTypeRef?
            let roleErr = AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &roleValue)
            if roleErr == .cannotComplete || roleErr == .apiDisabled || roleErr == .notImplemented {
                break
            }
            guard roleErr == .success, let role = roleValue as? String, role == kAXWindowRole else {
                continue
            }

            var wid: CGWindowID = 0
            if getWindow(element, &wid) == .success, remaining.contains(wid) {
                result[wid] = element
                remaining.remove(wid)
            }
        }

        return result
    }
}
