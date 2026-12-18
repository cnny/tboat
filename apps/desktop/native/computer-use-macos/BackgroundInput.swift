import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import Foundation

// MARK: - Dynamic Active Keyboard Layout Lookup

private final class DynamicKeyboardLayoutCache: @unchecked Sendable {
    static let shared = DynamicKeyboardLayoutCache()

    private let lock = NSLock()
    private var cachedSourceId: String?
    private var charMap: [String: (keyCode: CGKeyCode, shift: Bool)] = [:]

    private static let excludedKeyCodes: Set<UInt16> = [
        // Whitespace / control keys
        0x24, 0x30, 0x31, 0x33, 0x35,
        // Modifier keys
        0x36, 0x37, 0x38, 0x39, 0x3A, 0x3B, 0x3C, 0x3D, 0x3E, 0x3F,
        // Numpad & non-main-row keys (prefer main keyboard keys)
        0x40, 0x41, 0x43, 0x45, 0x47, 0x48, 0x49, 0x4A, 0x4B, 0x4C,
        0x4E, 0x4F, 0x50, 0x51, 0x52, 0x53, 0x54, 0x55, 0x56, 0x57,
        0x58, 0x59, 0x5A, 0x5B, 0x5C,
        // Function & navigation keys
        0x60, 0x61, 0x62, 0x63, 0x64, 0x65, 0x67, 0x69, 0x6A, 0x6B,
        0x6D, 0x6F, 0x71, 0x72, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78,
        0x79, 0x7A, 0x7B, 0x7C, 0x7D, 0x7E,
    ]

    func lookup(character: String) -> (keyCode: CGKeyCode, shift: Bool)? {
        guard character.count == 1 else { return nil }

        let snapshot: (sourceId: String, layoutData: Data?, kbdType: UInt32)? = MainThread.sync {
            var source = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue()
            var rawLayout = source.flatMap { TISGetInputSourceProperty($0, kTISPropertyUnicodeKeyLayoutData) }
            if rawLayout == nil {
                // IME input sources (e.g. Pinyin, Romaji) do not carry a uchr table directly;
                // fall back to the active ASCII-capable keyboard layout.
                source = TISCopyCurrentASCIICapableKeyboardLayoutInputSource()?.takeRetainedValue()
                rawLayout = source.flatMap { TISGetInputSourceProperty($0, kTISPropertyUnicodeKeyLayoutData) }
            }
            guard let resolvedSource = source else { return nil }

            let idStr: String
            if let rawId = TISGetInputSourceProperty(resolvedSource, kTISPropertyInputSourceID) {
                idStr = Unmanaged<CFString>.fromOpaque(rawId).takeUnretainedValue() as String
            } else {
                idStr = "unknown"
            }

            let kbdType = UInt32(LMGetKbdType())
            self.lock.lock()
            let cacheValid = (self.cachedSourceId == idStr && !self.charMap.isEmpty)
            self.lock.unlock()
            if cacheValid {
                return (idStr, nil, kbdType)
            }

            guard let rawDataPtr = rawLayout else { return nil }
            let cfData = Unmanaged<CFData>.fromOpaque(rawDataPtr).takeUnretainedValue()
            guard let bytesPtr = CFDataGetBytePtr(cfData) else { return nil }
            let length = CFDataGetLength(cfData)
            guard length > 0 else { return nil }
            return (idStr, Data(bytes: bytesPtr, count: length), kbdType)
        }

        guard let snap = snapshot else { return nil }

        lock.lock()
        defer { lock.unlock() }
        if cachedSourceId == snap.sourceId && !charMap.isEmpty {
            return charMap[character]
        }
        guard let layoutData = snap.layoutData, !layoutData.isEmpty else {
            return nil
        }

        var map: [String: (keyCode: CGKeyCode, shift: Bool)] = [:]
        let shiftModState = UInt32((shiftKey >> 8) & 0xFF) // 0x02

        layoutData.withUnsafeBytes { rawBuf in
            guard let base = rawBuf.baseAddress else { return }
            let layoutPtr = base.assumingMemoryBound(to: UCKeyboardLayout.self)

            // Pass 1: unshifted mappings (preferred over shifted if duplicated)
            for code in UInt16(0)..<UInt16(128) where !Self.excludedKeyCodes.contains(code) {
                if let str = Self.translateKey(
                    layoutPtr: layoutPtr,
                    keyCode: code,
                    modifierState: 0,
                    keyboardType: snap.kbdType
                ), str.count == 1, map[str] == nil {
                    map[str] = (CGKeyCode(code), false)
                }
            }

            // Pass 2: shifted mappings
            for code in UInt16(0)..<UInt16(128) where !Self.excludedKeyCodes.contains(code) {
                if let str = Self.translateKey(
                    layoutPtr: layoutPtr,
                    keyCode: code,
                    modifierState: shiftModState,
                    keyboardType: snap.kbdType
                ), str.count == 1, map[str] == nil {
                    map[str] = (CGKeyCode(code), true)
                }
            }
        }

        cachedSourceId = snap.sourceId
        charMap = map
        return map[character]
    }

    private static func translateKey(
        layoutPtr: UnsafePointer<UCKeyboardLayout>,
        keyCode: UInt16,
        modifierState: UInt32,
        keyboardType: UInt32
    ) -> String? {
        var deadKeyState: UInt32 = 0
        var chars = [UniChar](repeating: 0, count: 4)
        var actualLength = 0
        let status = UCKeyTranslate(
            layoutPtr,
            keyCode,
            UInt16(kUCKeyActionDown),
            modifierState,
            keyboardType,
            OptionBits(kUCKeyTranslateNoDeadKeysMask),
            &deadKeyState,
            chars.count,
            &actualLength,
            &chars
        )
        guard status == noErr, actualLength > 0 else { return nil }
        return String(utf16CodeUnits: chars, count: actualLength)
    }
}

// MARK: - Key Codes & Modifiers

enum KeyMapping {
    struct ParsedChord: Sendable {
        let modifiers: Set<String>
        let flags: CGEventFlags
        let normalizedKey: String
        let keyCode: CGKeyCode
        let requiresShiftForSymbol: Bool
    }

    static func parseModifierList(_ raw: String?) throws -> (names: [String], set: Set<String>, flags: CGEventFlags) {
        guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return ([], [], [])
        }
        let parts = raw.split { $0 == "+" || $0 == "," || $0 == " " }
            .map { String($0).trimmingCharacters(in: .whitespaces).lowercased() }
            .filter { !$0.isEmpty }

        var names: [String] = []
        var set = Set<String>()
        var flags: CGEventFlags = []

        for part in parts {
            guard let (norm, flag) = normalizeModifier(part) else {
                throw HelperError(.invalidArgument, "Unknown modifier '\(part)'.")
            }
            if !set.contains(norm) {
                set.insert(norm)
                names.append(norm)
                flags.insert(flag)
            }
        }
        return (names, set, flags)
    }

    static func normalizeModifier(_ token: String) -> (String, CGEventFlags)? {
        switch token.lowercased() {
        case "cmd", "command", "meta", "super", "win", "cmdorctrl", "commandorcontrol":
            return ("cmd", .maskCommand)
        case "ctrl", "control":
            return ("ctrl", .maskControl)
        case "alt", "option", "opt":
            return ("alt", .maskAlternate)
        case "shift":
            return ("shift", .maskShift)
        case "fn", "function":
            return ("fn", .maskSecondaryFn)
        default:
            return nil
        }
    }

    static func parseSingleKey(_ rawKey: String) throws -> (normalizedKey: String, keyCode: CGKeyCode, shift: Bool) {
        let trimmed = rawKey == " " ? " " : rawKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 256 else {
            throw HelperError(.invalidArgument, "Parameter 'key' must be a non-empty string up to 256 characters.")
        }
        if trimmed.contains("+") && trimmed != "+" {
            throw HelperError(.invalidArgument, "pressKey accepts a single key only; use hotkey for key chords like '\(trimmed)'.")
        }
        guard let mapped = keyCode(for: trimmed, preserveUppercaseShift: true) else {
            throw HelperError(.invalidArgument, "Unsupported key '\(trimmed)'.")
        }
        return mapped
    }

    static func parseHotkey(_ rawChord: String) throws -> ParsedChord {
        let trimmed = rawChord.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 256 else {
            throw HelperError(.invalidArgument, "Parameter 'key' must be a non-empty hotkey chord.")
        }

        // Trailing "++" encodes literal "+" as the key (e.g. "Cmd++").
        var tokens: [String]
        if trimmed.hasSuffix("++") {
            let prefix = String(trimmed.dropLast(2))
            tokens = prefix.split(separator: "+", omittingEmptySubsequences: false).map {
                String($0).trimmingCharacters(in: .whitespaces)
            }
            tokens.append("+")
        } else {
            tokens = trimmed.split(separator: "+", omittingEmptySubsequences: false).map {
                String($0).trimmingCharacters(in: .whitespaces)
            }
        }

        guard tokens.count >= 2, tokens.allSatisfy({ !$0.isEmpty }) else {
            throw HelperError(.invalidArgument, "Hotkey '\(trimmed)' must include at least one modifier and exactly one key.")
        }

        let keyToken = tokens.removeLast()
        var modSet = Set<String>()
        var flags: CGEventFlags = []

        for tok in tokens {
            guard let (norm, flag) = normalizeModifier(tok) else {
                throw HelperError(.invalidArgument, "Unknown hotkey modifier '\(tok)' in '\(trimmed)'.")
            }
            modSet.insert(norm)
            flags.insert(flag)
        }

        guard !modSet.isEmpty else {
            throw HelperError(.invalidArgument, "Hotkey '\(trimmed)' must contain at least one modifier.")
        }

        // Do not infer implicit Shift from uppercase letters in hotkeys (e.g. "Cmd+C" means Cmd+c),
        // while still adding Shift for shifted symbols (e.g. "Cmd+?", "Cmd++").
        guard let mapped = keyCode(for: keyToken, preserveUppercaseShift: false) else {
            throw HelperError(.invalidArgument, "Unsupported hotkey key '\(keyToken)' in '\(trimmed)'.")
        }

        if mapped.shift {
            flags.insert(.maskShift)
            modSet.insert("shift")
        }

        return ParsedChord(
            modifiers: modSet,
            flags: flags,
            normalizedKey: mapped.normalizedKey,
            keyCode: mapped.keyCode,
            requiresShiftForSymbol: mapped.shift
        )
    }

    /// Resolves a key name or single character to a virtual keycode using the active macOS keyboard layout
    /// (`TISCopyCurrentKeyboardLayoutInputSource` + `UCKeyTranslate`), with full US-ANSI fallback.
    static func keyCode(
        for raw: String,
        preserveUppercaseShift: Bool = false
    ) -> (normalizedKey: String, keyCode: CGKeyCode, shift: Bool)? {
        let lower = raw.lowercased()

        // 1. Named non-character / layout-independent keys (control, whitespace, navigation, function keys)
        if let special = specialKeyCode(forLowercased: lower) {
            return special
        }

        // 2. Named punctuation aliases (resolved to their canonical character so active layout applies)
        let canonicalChar: String?
        switch lower {
        case "equal", "equals": canonicalChar = "="
        case "plus": canonicalChar = "+"
        case "minus", "hyphen": canonicalChar = "-"
        case "underscore": canonicalChar = "_"
        case "bracketleft": canonicalChar = "["
        case "bracketright": canonicalChar = "]"
        case "braceleft": canonicalChar = "{"
        case "braceright": canonicalChar = "}"
        case "quote", "apostrophe": canonicalChar = "'"
        case "doublequote", "quotedbl": canonicalChar = "\""
        case "semicolon": canonicalChar = ";"
        case "colon": canonicalChar = ":"
        case "backslash": canonicalChar = "\\"
        case "bar", "pipe": canonicalChar = "|"
        case "comma": canonicalChar = ","
        case "less": canonicalChar = "<"
        case "period", "dot": canonicalChar = "."
        case "greater": canonicalChar = ">"
        case "slash": canonicalChar = "/"
        case "question": canonicalChar = "?"
        case "backquote", "grave": canonicalChar = "`"
        case "tilde": canonicalChar = "~"
        case "exclamation", "exclam": canonicalChar = "!"
        case "at": canonicalChar = "@"
        case "numbersign", "hash": canonicalChar = "#"
        case "dollar": canonicalChar = "$"
        case "percent": canonicalChar = "%"
        case "caret", "asciicircum": canonicalChar = "^"
        case "ampersand": canonicalChar = "&"
        case "asterisk": canonicalChar = "*"
        case "parenleft": canonicalChar = "("
        case "parenright": canonicalChar = ")"
        default:
            canonicalChar = raw.count == 1 ? raw : nil
        }

        guard let target = canonicalChar, target.count == 1 else {
            return nil
        }

        let isUppercaseLetter = target.first.map { $0.isLetter && $0.isUppercase } ?? false
        let lookupChar: String
        let normalizedKey: String
        if isUppercaseLetter && !preserveUppercaseShift {
            lookupChar = target.lowercased()
            normalizedKey = lookupChar
        } else if isUppercaseLetter {
            lookupChar = target
            normalizedKey = target.lowercased()
        } else {
            lookupChar = target
            normalizedKey = target.lowercased()
        }

        // 3. Query live macOS keyboard layout via Carbon TIS + UCKeyTranslate
        if let dynamic = DynamicKeyboardLayoutCache.shared.lookup(character: lookupChar) {
            return (normalizedKey, dynamic.keyCode, dynamic.shift)
        }

        // 4. Complete US-ANSI fallback (including all shifted ASCII symbols & uppercase letters)
        return usAnsiFallbackKeyCode(for: lookupChar, normalizedKey: normalizedKey)
    }

    private static func specialKeyCode(forLowercased lower: String) -> (normalizedKey: String, keyCode: CGKeyCode, shift: Bool)? {
        switch lower {
        // Whitespace & Control
        case "return", "enter", "kp_enter": return ("return", 0x24, false)
        case "tab": return ("tab", 0x30, false)
        case "space", "spacebar", " ": return ("space", 0x31, false)
        case "backspace", "delete", "back": return ("backspace", 0x33, false)
        case "escape", "esc": return ("escape", 0x35, false)
        case "forwarddelete", "del", "deleteforward": return ("forwarddelete", 0x75, false)

        // Navigation
        case "left", "arrowleft": return ("left", 0x7B, false)
        case "right", "arrowright": return ("right", 0x7C, false)
        case "down", "arrowdown": return ("down", 0x7D, false)
        case "up", "arrowup": return ("up", 0x7E, false)
        case "home": return ("home", 0x73, false)
        case "end": return ("end", 0x77, false)
        case "pageup", "pgup": return ("pageup", 0x74, false)
        case "pagedown", "pgdn": return ("pagedown", 0x79, false)

        // Function keys
        case "f1": return ("f1", 0x7A, false)
        case "f2": return ("f2", 0x78, false)
        case "f3": return ("f3", 0x63, false)
        case "f4": return ("f4", 0x76, false)
        case "f5": return ("f5", 0x60, false)
        case "f6": return ("f6", 0x61, false)
        case "f7": return ("f7", 0x62, false)
        case "f8": return ("f8", 0x64, false)
        case "f9": return ("f9", 0x65, false)
        case "f10": return ("f10", 0x6D, false)
        case "f11": return ("f11", 0x67, false)
        case "f12": return ("f12", 0x6F, false)
        case "f13": return ("f13", 0x69, false)
        case "f14": return ("f14", 0x6B, false)
        case "f15": return ("f15", 0x71, false)
        case "f16": return ("f16", 0x6A, false)
        case "f17": return ("f17", 0x40, false)
        case "f18": return ("f18", 0x4F, false)
        case "f19": return ("f19", 0x50, false)
        case "f20": return ("f20", 0x5A, false)

        default:
            return nil
        }
    }

    private static func usAnsiFallbackKeyCode(
        for char: String,
        normalizedKey: String
    ) -> (normalizedKey: String, keyCode: CGKeyCode, shift: Bool)? {
        let isUpper = char.first.map { $0.isASCII && $0.isLetter && $0.isUppercase } ?? false
        switch char.lowercased() {
        // Letters
        case "a": return (normalizedKey, 0x00, isUpper)
        case "s": return (normalizedKey, 0x01, isUpper)
        case "d": return (normalizedKey, 0x02, isUpper)
        case "f": return (normalizedKey, 0x03, isUpper)
        case "h": return (normalizedKey, 0x04, isUpper)
        case "g": return (normalizedKey, 0x05, isUpper)
        case "z": return (normalizedKey, 0x06, isUpper)
        case "x": return (normalizedKey, 0x07, isUpper)
        case "c": return (normalizedKey, 0x08, isUpper)
        case "v": return (normalizedKey, 0x09, isUpper)
        case "b": return (normalizedKey, 0x0B, isUpper)
        case "q": return (normalizedKey, 0x0C, isUpper)
        case "w": return (normalizedKey, 0x0D, isUpper)
        case "e": return (normalizedKey, 0x0E, isUpper)
        case "r": return (normalizedKey, 0x0F, isUpper)
        case "y": return (normalizedKey, 0x10, isUpper)
        case "t": return (normalizedKey, 0x11, isUpper)
        case "o": return (normalizedKey, 0x1F, isUpper)
        case "u": return (normalizedKey, 0x20, isUpper)
        case "i": return (normalizedKey, 0x22, isUpper)
        case "p": return (normalizedKey, 0x23, isUpper)
        case "l": return (normalizedKey, 0x25, isUpper)
        case "j": return (normalizedKey, 0x26, isUpper)
        case "k": return (normalizedKey, 0x28, isUpper)
        case "n": return (normalizedKey, 0x2D, isUpper)
        case "m": return (normalizedKey, 0x2E, isUpper)

        // Digits & Shifted Digit Symbols
        case "1": return ("1", 0x12, false)
        case "!": return ("!", 0x12, true)
        case "2": return ("2", 0x13, false)
        case "@": return ("@", 0x13, true)
        case "3": return ("3", 0x14, false)
        case "#": return ("#", 0x14, true)
        case "4": return ("4", 0x15, false)
        case "$": return ("$", 0x15, true)
        case "5": return ("5", 0x17, false)
        case "%": return ("%", 0x17, true)
        case "6": return ("6", 0x16, false)
        case "^": return ("^", 0x16, true)
        case "7": return ("7", 0x1A, false)
        case "&": return ("&", 0x1A, true)
        case "8": return ("8", 0x1C, false)
        case "*": return ("*", 0x1C, true)
        case "9": return ("9", 0x19, false)
        case "(": return ("(", 0x19, true)
        case "0": return ("0", 0x1D, false)
        case ")": return (")", 0x1D, true)

        // Punctuation & Shifted Symbols
        case "=": return ("=", 0x18, false)
        case "+": return ("+", 0x18, true)
        case "-": return ("-", 0x1B, false)
        case "_": return ("_", 0x1B, true)
        case "]": return ("]", 0x1E, false)
        case "}": return ("}", 0x1E, true)
        case "[": return ("[", 0x21, false)
        case "{": return ("{", 0x21, true)
        case "'": return ("'", 0x27, false)
        case "\"": return ("\"", 0x27, true)
        case ";": return (";", 0x29, false)
        case ":": return (":", 0x29, true)
        case "\\": return ("\\", 0x2A, false)
        case "|": return ("|", 0x2A, true)
        case ",": return (",", 0x2B, false)
        case "<": return ("<", 0x2B, true)
        case "/": return ("/", 0x2C, false)
        case "?": return ("?", 0x2C, true)
        case ".": return (".", 0x2F, false)
        case ">": return (">", 0x2F, true)
        case "`": return ("`", 0x32, false)
        case "~": return ("~", 0x32, true)

        default:
            return nil
        }
    }
}

// MARK: - Background Input Transport (SkyLight SLPS Protocol)

enum BackgroundInputTransport {
    static var isAvailable: Bool {
        PrivateAPIs.isBackgroundInputAvailable
    }

    private static func makePrivateEventSource() -> CGEventSource? {
        guard let source = CGEventSource(stateID: .privateState) else { return nil }
        source.localEventsSuppressionInterval = 0.0
        return source
    }

    /// Record type A (248 bytes): key-window gain (`gain=true` -> 0x01) / resign (`gain=false` -> 0x02).
    static func makeKeyWindowRecord(windowID: UInt32, gain: Bool) -> [UInt8] {
        var buf = [UInt8](repeating: 0, count: 0xf8)
        buf[0x04] = 0xf8
        buf[0x08] = 0x0d
        buf[0x3c] = UInt8(truncatingIfNeeded: windowID)
        buf[0x3d] = UInt8(truncatingIfNeeded: windowID >> 8)
        buf[0x3e] = UInt8(truncatingIfNeeded: windowID >> 16)
        buf[0x3f] = UInt8(truncatingIfNeeded: windowID >> 24)
        buf[0x8a] = gain ? 0x01 : 0x02
        return buf
    }

    /// Record type B (248 bytes): synthetic window-focus pair (`eventType = 0x01` then `0x02`).
    static func makeWindowFocusPairRecord(windowID: UInt32, eventType: UInt8) -> [UInt8] {
        var buf = [UInt8](repeating: 0, count: 0xf8)
        buf[0x04] = 0xf8
        buf[0x08] = eventType
        for i in 0x20..<0x30 {
            buf[i] = 0xff
        }
        buf[0x3a] = 0x10
        buf[0x3c] = UInt8(truncatingIfNeeded: windowID)
        buf[0x3d] = UInt8(truncatingIfNeeded: windowID >> 8)
        buf[0x3e] = UInt8(truncatingIfNeeded: windowID >> 16)
        buf[0x3f] = UInt8(truncatingIfNeeded: windowID >> 24)
        return buf
    }

    /// Guards against stealing typing/pointer focus from a different key window of the currently frontmost app.
    static func assertActiveAppKeyWindowCompatible(pid: pid_t, targetWindowID: CGWindowID) throws -> Bool {
        let isActive = MainThread.sync {
            NSRunningApplication(processIdentifier: pid)?.isActive ?? false
        }
        guard isActive else {
            return false // App is in background
        }
        let appElement = AXUIElementCreateApplication(pid)
        let attrs = AXHelper.copyMultipleAttributes(
            appElement,
            [kAXFocusedWindowAttribute, kAXMainWindowAttribute]
        )
        let focusedWid = AXHelper.extractElement(attrs[kAXFocusedWindowAttribute])
            .flatMap { PrivateAPIs.windowID(for: $0) }
        let mainWid = AXHelper.extractElement(attrs[kAXMainWindowAttribute])
            .flatMap { PrivateAPIs.windowID(for: $0) }

        // Treat targetWindowID as compatible when it is either the focused window OR the main window
        // (e.g. Chrome fullscreen auxiliary overlay strip may report as AXFocusedWindow while the browser
        // window itself is AXMainWindow).
        if focusedWid == targetWindowID || mainWid == targetWindowID {
            return true
        }

        if let actualWid = focusedWid ?? mainWid {
            throw HelperError(
                .backgroundUnavailable,
                "Target window (\(targetWindowID)) is not the key window (\(actualWid)) of the currently active application. Nothing was sent. Ask the user before retrying with restoreWindow: true."
            )
        }
        throw HelperError(
            .backgroundUnavailable,
            "Target application is currently active, but its key window could not be verified. Nothing was sent. Ask the user before retrying with restoreWindow: true."
        )
    }

    /// Executes `body` while holding a temporary SkyLight synthetic key-window focus on `windowID`,
    /// verifying `OSStatus == noErr` on focus acquisition and releasing focus in `defer`.
    static func withBackgroundWindowFocus(
        pid: pid_t,
        windowID: CGWindowID,
        body: () throws -> Void
    ) throws {
        let alreadyActiveKey = try assertActiveAppKeyWindowCompatible(pid: pid, targetWindowID: windowID)
        if alreadyActiveKey {
            try body()
            return
        }

        guard let getPsn = PrivateAPIs.getProcessForPID,
              let postRecord = PrivateAPIs.slpsPostEventRecordTo
        else {
            throw HelperError(
                .backgroundUnavailable,
                "SkyLight background input transport is unavailable on this macOS version. Nothing was sent. Ask the user before retrying with restoreWindow: true."
            )
        }

        var psn = LegacyProcessSerialNumber()
        let psnStatus = withUnsafeMutablePointer(to: &psn) { ptr in
            getPsn(pid, UnsafeMutableRawPointer(ptr))
        }
        guard psnStatus == noErr else {
            throw HelperError(
                .backgroundUnavailable,
                "Failed to resolve ProcessSerialNumber for pid \(pid) (OSStatus \(psnStatus)). Nothing was sent. Ask the user before retrying with restoreWindow: true."
            )
        }

        var gainRec = makeKeyWindowRecord(windowID: windowID, gain: true)
        let gainStatus = withUnsafeMutablePointer(to: &psn) { ptr in
            postRecord(UnsafeMutableRawPointer(ptr), &gainRec)
        }
        guard gainStatus == noErr else {
            throw HelperError(
                .backgroundUnavailable,
                "SkyLight SLPS key-window focus gain failed (OSStatus \(gainStatus)). Nothing was sent. Ask the user before retrying with restoreWindow: true."
            )
        }

        defer {
            usleep(50_000)
            var resignRec = makeKeyWindowRecord(windowID: windowID, gain: false)
            _ = withUnsafeMutablePointer(to: &psn) { ptr in
                postRecord(UnsafeMutableRawPointer(ptr), &resignRec)
            }
        }

        usleep(20_000)

        var pair1 = makeWindowFocusPairRecord(windowID: windowID, eventType: 0x01)
        var pair2 = makeWindowFocusPairRecord(windowID: windowID, eventType: 0x02)
        let (pair1Status, pair2Status): (OSStatus, OSStatus) = withUnsafeMutablePointer(to: &psn) { ptr in
            let raw = UnsafeMutableRawPointer(ptr)
            let s1 = postRecord(raw, &pair1)
            let s2 = postRecord(raw, &pair2)
            return (s1, s2)
        }
        guard pair1Status == noErr && pair2Status == noErr else {
            throw HelperError(
                .backgroundUnavailable,
                "SkyLight SLPS window-focus pair failed (OSStatus \(pair1Status)/\(pair2Status)). Nothing was sent. Ask the user before retrying with restoreWindow: true."
            )
        }
        usleep(50_000)

        try body()
    }

    /// Native views and Chromium web nodes (`ChromeAXNodeId`) do NOT need SLPS focus for clicks;
    /// non-Chromium `AXWebArea` (Safari and embedded `WKWebView` apps) requires SLPS focus.
    static func needsSLPSFocusForClick(
        element: AXUIElement?,
        bundleId: String?,
        window: WindowInfoModel? = nil
    ) -> Bool {
        if let el = element {
            var current: AXUIElement? = el
            var hops = 0
            while let node = current, hops < 48 {
                hops += 1
                let role = AXHelper.stringAttribute(node, kAXRoleAttribute) ?? ""
                if role == kAXWindowRole {
                    return false
                }
                if role == "AXWebArea" {
                    let isChromium = AXHelper.attributeNames(el).contains("ChromeAXNodeId") ||
                                     AXHelper.attributeNames(node).contains("ChromeAXNodeId")
                    return !isChromium
                }
                current = AXHelper.elementAttribute(node, kAXParentAttribute)
            }
            return false
        }

        // Fallback when hit-test returned nil: detect Safari/WebKit AND non-Safari WKWebView apps.
        if let bid = bundleId?.lowercased(), bid == "com.apple.safari" || bid.contains("webkit") {
            return true
        }
        if let axWin = window?.axElement, windowContainsNonChromiumWebArea(axWin) {
            return true
        }
        return false
    }

    private static func windowContainsNonChromiumWebArea(_ axWindow: AXUIElement) -> Bool {
        var queue: [(AXUIElement, Int)] = [(axWindow, 0)]
        var visited = 0
        let maxNodes = 24
        let maxDepth = 5

        while !queue.isEmpty && visited < maxNodes {
            let (node, depth) = queue.removeFirst()
            visited += 1
            let role = AXHelper.stringAttribute(node, kAXRoleAttribute) ?? ""
            if role == "AXWebArea" {
                return !AXHelper.attributeNames(node).contains("ChromeAXNodeId")
            }
            if depth < maxDepth {
                for child in AXHelper.elementArrayAttribute(node, kAXChildrenAttribute).prefix(8) {
                    queue.append((child, depth + 1))
                }
            }
        }
        return false
    }

    /// Raises, unminimizes, and activates the target window in foreground when `restoreWindow: true`,
    /// polling with a bounded timeout until `!minimized && app.isActive` with a stable non-zero frame.
    static func bringWindowToForeground(app: NSRunningApplication, window: WindowInfoModel) {
        var wasMinimized = false
        if let axWin = window.axElement {
            if AXHelper.boolAttribute(axWin, kAXMinimizedAttribute) == true {
                wasMinimized = true
                _ = AXUIElementSetAttributeValue(axWin, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
            }
            _ = AXUIElementPerformAction(axWin, kAXRaiseAction as CFString)
            _ = AXUIElementSetAttributeValue(axWin, kAXMainAttribute as CFString, kCFBooleanTrue)
        }

        MainThread.sync {
            if app.isHidden {
                _ = app.unhide()
            }
            if #available(macOS 14.0, *) {
                _ = app.activate()
            } else {
                _ = app.activate(options: NSApplication.ActivationOptions(rawValue: 1 << 1))
            }
        }

        let timeoutSeconds = wasMinimized ? 1.0 : 0.45
        let deadline = CFAbsoluteTimeGetCurrent() + timeoutSeconds
        var previousFrame: CGRect? = nil
        var stablePolls = 0
        let requiredStablePolls = wasMinimized ? 2 : 1

        while CFAbsoluteTimeGetCurrent() < deadline {
            let isActive = MainThread.sync { app.isActive }
            let isMin = window.axElement.flatMap { AXHelper.boolAttribute($0, kAXMinimizedAttribute) } ?? false
            let currentFrame = window.axElement.flatMap { AXHelper.frame(of: $0) } ?? window.frame
            let hasValidFrame = currentFrame.width > 1 && currentFrame.height > 1

            if isActive && !isMin && hasValidFrame {
                if let prev = previousFrame,
                   abs(prev.origin.x - currentFrame.origin.x) < 1.0,
                   abs(prev.origin.y - currentFrame.origin.y) < 1.0,
                   abs(prev.size.width - currentFrame.size.width) < 1.0,
                   abs(prev.size.height - currentFrame.size.height) < 1.0 {
                    stablePolls += 1
                    if stablePolls >= requiredStablePolls {
                        break
                    }
                } else {
                    stablePolls = 0
                }
                previousFrame = currentFrame
            } else {
                stablePolls = 0
                previousFrame = nil
            }
            usleep(25_000)
        }
    }

    /// Shared foreground pointer wrapper: ensures window is active, saves pointer position,
    /// restores cursor unconditionally in `defer`, and clears macOS's 250ms warp suppression interval.
    private static func withForegroundPointerRestore(
        app: NSRunningApplication,
        window: WindowInfoModel,
        alreadyBroughtToForeground: Bool,
        body: (_ freshFrame: CGRect, _ source: CGEventSource?) throws -> Void
    ) throws {
        if !alreadyBroughtToForeground {
            bringWindowToForeground(app: app, window: window)
        }
        let freshFrame = window.axElement.flatMap { AXHelper.frame(of: $0) } ?? window.frame
        let savedCursor = CGEvent(source: nil)?.location
        let source = makePrivateEventSource()
        defer {
            if let saved = savedCursor {
                usleep(15_000)
                CGWarpMouseCursorPosition(saved)
                CGAssociateMouseAndMouseCursorPosition(1)
            }
        }
        try body(freshFrame, source)
    }

    // MARK: - Pointer & Keyboard Event Senders

    static func sendClick(
        app: NSRunningApplication,
        window: WindowInfoModel,
        windowLocalPoint: CGPoint,
        mouseButton: String,
        clickCount: Int,
        modifierFlags: CGEventFlags,
        useSLPS: Bool,
        foreground: Bool,
        alreadyBroughtToForeground: Bool = false
    ) throws {
        guard let wid = window.id else {
            throw HelperError(
                .backgroundUnavailable,
                "Window has no CGWindowID for synthetic pointer input. Nothing was sent. Ask the user before retrying with restoreWindow: true."
            )
        }

        let (downType, upType, cgButton): (CGEventType, CGEventType, CGMouseButton)
        switch mouseButton {
        case "right":
            downType = .rightMouseDown
            upType = .rightMouseUp
            cgButton = .right
        case "middle":
            downType = .otherMouseDown
            upType = .otherMouseUp
            cgButton = .center
        default:
            downType = .leftMouseDown
            upType = .leftMouseUp
            cgButton = .left
        }

        if foreground {
            try withForegroundPointerRestore(
                app: app,
                window: window,
                alreadyBroughtToForeground: alreadyBroughtToForeground
            ) { freshFrame, source in
                let screenPt = CGPoint(x: freshFrame.minX + windowLocalPoint.x, y: freshFrame.minY + windowLocalPoint.y)
                for state in 1...max(1, clickCount) {
                    guard let down = CGEvent(mouseEventSource: source, mouseType: downType, mouseCursorPosition: screenPt, mouseButton: cgButton),
                          let up = CGEvent(mouseEventSource: source, mouseType: upType, mouseCursorPosition: screenPt, mouseButton: cgButton)
                    else {
                        throw HelperError(.accessibilityError, "Failed to allocate CGEvent for foreground click.")
                    }
                    down.flags = modifierFlags
                    down.setIntegerValueField(.mouseEventClickState, value: Int64(state))
                    down.post(tap: .cghidEventTap)
                    usleep(28_000)

                    up.flags = modifierFlags
                    up.setIntegerValueField(.mouseEventClickState, value: Int64(state))
                    up.post(tap: .cghidEventTap)
                    usleep(28_000)
                }
            }
            return
        }

        // Background delivery
        guard let setWindowLoc = PrivateAPIs.cgEventSetWindowLocation else {
            throw HelperError(
                .backgroundUnavailable,
                "CGEventSetWindowLocation is unavailable for background click input. Nothing was sent. Ask the user before retrying with restoreWindow: true."
            )
        }

        let screenPt = CGPoint(x: window.frame.minX + windowLocalPoint.x, y: window.frame.minY + windowLocalPoint.y)
        let pid = app.processIdentifier
        let source = makePrivateEventSource()

        let deliver: () throws -> Void = {
            for state in 1...max(1, clickCount) {
                guard let down = CGEvent(mouseEventSource: source, mouseType: downType, mouseCursorPosition: screenPt, mouseButton: cgButton),
                      let up = CGEvent(mouseEventSource: source, mouseType: upType, mouseCursorPosition: screenPt, mouseButton: cgButton)
                else {
                    throw HelperError(.accessibilityError, "Failed to allocate CGEvent for background click.")
                }

                down.flags = modifierFlags
                down.setIntegerValueField(.mouseEventClickState, value: Int64(state))
                down.location = screenPt
                down.setIntegerValueField(PrivateAPIs.cgEventWindowNumberField, value: Int64(wid))
                setWindowLoc(down, windowLocalPoint)
                down.postToPid(pid)
                usleep(28_000)

                up.flags = modifierFlags
                up.setIntegerValueField(.mouseEventClickState, value: Int64(state))
                up.location = screenPt
                up.setIntegerValueField(PrivateAPIs.cgEventWindowNumberField, value: Int64(wid))
                setWindowLoc(up, windowLocalPoint)
                up.postToPid(pid)
                usleep(28_000)
            }
        }

        if useSLPS {
            try withBackgroundWindowFocus(pid: pid, windowID: wid, body: deliver)
        } else {
            // Direct no-SLPS clicks address `wid` explicitly via kCGEventWindowNumber + CGEventSetWindowLocation.
            try deliver()
        }
    }

    static func sendScroll(
        app: NSRunningApplication,
        window: WindowInfoModel,
        windowLocalPoint: CGPoint,
        direction: String,
        pages: Double,
        foreground: Bool,
        alreadyBroughtToForeground: Bool = false
    ) throws {
        guard let wid = window.id else {
            throw HelperError(
                .backgroundUnavailable,
                "Window has no CGWindowID for scroll input. Nothing was sent. Ask the user before retrying with restoreWindow: true."
            )
        }

        let totalPixels = max(60, Int32(round(abs(pages) * 360.0)))
        let steps = max(3, min(12, Int(ceil(abs(pages) * 4.0))))
        let stepDelta = max(10, totalPixels / Int32(steps))

        let wheel1Step: Int32
        let wheel2Step: Int32
        switch direction {
        case "up":
            wheel1Step = stepDelta
            wheel2Step = 0
        case "down":
            wheel1Step = -stepDelta
            wheel2Step = 0
        case "left":
            wheel1Step = 0
            wheel2Step = stepDelta
        case "right":
            wheel1Step = 0
            wheel2Step = -stepDelta
        default:
            throw HelperError(.invalidArgument, "Invalid scroll direction '\(direction)'.")
        }

        if foreground {
            try withForegroundPointerRestore(
                app: app,
                window: window,
                alreadyBroughtToForeground: alreadyBroughtToForeground
            ) { freshFrame, source in
                let screenPt = CGPoint(x: freshFrame.minX + windowLocalPoint.x, y: freshFrame.minY + windowLocalPoint.y)
                CGWarpMouseCursorPosition(screenPt)
                CGAssociateMouseAndMouseCursorPosition(1)
                usleep(15_000)

                for _ in 0..<steps {
                    guard let ev = CGEvent(
                        scrollWheelEvent2Source: source,
                        units: .pixel,
                        wheelCount: 2,
                        wheel1: wheel1Step,
                        wheel2: wheel2Step,
                        wheel3: 0
                    ) else { continue }
                    ev.flags = []
                    ev.location = screenPt
                    ev.post(tap: .cghidEventTap)
                    usleep(12_000)
                }
            }
            return
        }

        // Background scroll: addresses target window directly via kCGEventWindowNumber + CGEventSetWindowLocation (no SLPS needed).
        let pid = app.processIdentifier
        guard let setWindowLoc = PrivateAPIs.cgEventSetWindowLocation else {
            throw HelperError(
                .backgroundUnavailable,
                "CGEventSetWindowLocation is unavailable for background scroll input. Nothing was sent. Ask the user before retrying with restoreWindow: true."
            )
        }

        let source = makePrivateEventSource()
        let screenPt = CGPoint(x: window.frame.minX + windowLocalPoint.x, y: window.frame.minY + windowLocalPoint.y)
        for _ in 0..<steps {
            guard let ev = CGEvent(
                scrollWheelEvent2Source: source,
                units: .pixel,
                wheelCount: 2,
                wheel1: wheel1Step,
                wheel2: wheel2Step,
                wheel3: 0
            ) else { continue }
            ev.flags = []
            ev.location = screenPt
            ev.setIntegerValueField(PrivateAPIs.cgEventWindowNumberField, value: Int64(wid))
            setWindowLoc(ev, windowLocalPoint)
            ev.postToPid(pid)
            usleep(12_000)
        }
    }

    static func sendDrag(
        app: NSRunningApplication,
        window: WindowInfoModel,
        from: CGPoint,
        to: CGPoint,
        foreground: Bool,
        alreadyBroughtToForeground: Bool = false
    ) throws {
        guard let wid = window.id else {
            throw HelperError(
                .backgroundUnavailable,
                "Window has no CGWindowID for drag input. Nothing was sent. Ask the user before retrying with restoreWindow: true."
            )
        }

        if foreground {
            try withForegroundPointerRestore(
                app: app,
                window: window,
                alreadyBroughtToForeground: alreadyBroughtToForeground
            ) { freshFrame, source in
                let startPt = CGPoint(x: freshFrame.minX + from.x, y: freshFrame.minY + from.y)
                let endPt = CGPoint(x: freshFrame.minX + to.x, y: freshFrame.minY + to.y)

                guard let down = CGEvent(mouseEventSource: source, mouseType: .leftMouseDown, mouseCursorPosition: startPt, mouseButton: .left),
                      let up = CGEvent(mouseEventSource: source, mouseType: .leftMouseUp, mouseCursorPosition: endPt, mouseButton: .left)
                else {
                    throw HelperError(.accessibilityError, "Failed to allocate drag events.")
                }

                down.flags = []
                down.post(tap: .cghidEventTap)
                usleep(28_000)

                for i in 1...10 {
                    let t = CGFloat(i) / 10.0
                    let pt = CGPoint(x: startPt.x + (endPt.x - startPt.x) * t, y: startPt.y + (endPt.y - startPt.y) * t)
                    if let dragEv = CGEvent(mouseEventSource: source, mouseType: .leftMouseDragged, mouseCursorPosition: pt, mouseButton: .left) {
                        dragEv.flags = []
                        dragEv.post(tap: .cghidEventTap)
                    }
                    usleep(10_000)
                }

                up.flags = []
                up.post(tap: .cghidEventTap)
                usleep(28_000)
            }
            return
        }

        guard let setWindowLoc = PrivateAPIs.cgEventSetWindowLocation else {
            throw HelperError(
                .backgroundUnavailable,
                "CGEventSetWindowLocation is unavailable for background drag input. Nothing was sent. Ask the user before retrying with restoreWindow: true."
            )
        }

        let pid = app.processIdentifier
        let source = makePrivateEventSource()
        let startScreen = CGPoint(x: window.frame.minX + from.x, y: window.frame.minY + from.y)
        let endScreen = CGPoint(x: window.frame.minX + to.x, y: window.frame.minY + to.y)

        try withBackgroundWindowFocus(pid: pid, windowID: wid) {
            guard let down = CGEvent(mouseEventSource: source, mouseType: .leftMouseDown, mouseCursorPosition: startScreen, mouseButton: .left),
                  let up = CGEvent(mouseEventSource: source, mouseType: .leftMouseUp, mouseCursorPosition: endScreen, mouseButton: .left)
            else {
                throw HelperError(.accessibilityError, "Failed to allocate background drag events.")
            }

            down.flags = []
            down.location = startScreen
            down.setIntegerValueField(PrivateAPIs.cgEventWindowNumberField, value: Int64(wid))
            setWindowLoc(down, from)
            down.postToPid(pid)
            usleep(28_000)

            for i in 1...10 {
                let t = CGFloat(i) / 10.0
                let localPt = CGPoint(x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t)
                let screenPt = CGPoint(x: window.frame.minX + localPt.x, y: window.frame.minY + localPt.y)
                if let dragEv = CGEvent(mouseEventSource: source, mouseType: .leftMouseDragged, mouseCursorPosition: screenPt, mouseButton: .left) {
                    dragEv.flags = []
                    dragEv.location = screenPt
                    dragEv.setIntegerValueField(PrivateAPIs.cgEventWindowNumberField, value: Int64(wid))
                    setWindowLoc(dragEv, localPt)
                    dragEv.postToPid(pid)
                }
                usleep(10_000)
            }

            up.flags = []
            up.location = endScreen
            up.setIntegerValueField(PrivateAPIs.cgEventWindowNumberField, value: Int64(wid))
            setWindowLoc(up, to)
            up.postToPid(pid)
            usleep(28_000)
        }
    }

    static func sendKeyEvents(
        app: NSRunningApplication,
        window: WindowInfoModel,
        events: [CGEvent],
        delayMicros: useconds_t = 10_000,
        foreground: Bool,
        alreadyBroughtToForeground: Bool = false
    ) throws {
        guard !events.isEmpty else { return }

        if foreground {
            if !alreadyBroughtToForeground {
                bringWindowToForeground(app: app, window: window)
            }
            for ev in events {
                ev.post(tap: .cghidEventTap)
                if delayMicros > 0 { usleep(delayMicros) }
            }
            return
        }

        guard let wid = window.id else {
            throw HelperError(
                .backgroundUnavailable,
                "Window has no CGWindowID for background key input. Nothing was sent. Ask the user before retrying with restoreWindow: true."
            )
        }

        let pid = app.processIdentifier
        try withBackgroundWindowFocus(pid: pid, windowID: wid) {
            for ev in events {
                ev.postToPid(pid)
                if delayMicros > 0 { usleep(delayMicros) }
            }
        }
    }

    static func makeKeyChordEvents(keyCode: CGKeyCode, flags: CGEventFlags) throws -> [CGEvent] {
        let source = makePrivateEventSource()
        let modifierSpecs: [(flag: CGEventFlags, keyCode: CGKeyCode)] = [
            (.maskCommand, 0x37),     // kVK_Command
            (.maskControl, 0x3B),     // kVK_Control
            (.maskAlternate, 0x3A),   // kVK_Option
            (.maskShift, 0x38),       // kVK_Shift
            (.maskSecondaryFn, 0x3F), // kVK_Function
        ]
        let activeMods = modifierSpecs.filter { flags.contains($0.flag) }

        var events: [CGEvent] = []
        events.reserveCapacity(activeMods.count * 2 + 2)

        var heldFlags: CGEventFlags = []
        for mod in activeMods {
            guard let modDown = CGEvent(keyboardEventSource: source, virtualKey: mod.keyCode, keyDown: true) else {
                throw HelperError(.accessibilityError, "Failed to create modifier keyDown CGEvent.")
            }
            heldFlags.insert(mod.flag)
            modDown.flags = heldFlags
            events.append(modDown)
        }

        guard let down = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: true),
              let up = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: false)
        else {
            throw HelperError(.accessibilityError, "Failed to create keyboard CGEvent.")
        }
        down.flags = flags
        up.flags = flags
        events.append(down)
        events.append(up)

        for mod in activeMods.reversed() {
            guard let modUp = CGEvent(keyboardEventSource: source, virtualKey: mod.keyCode, keyDown: false) else {
                throw HelperError(.accessibilityError, "Failed to create modifier keyUp CGEvent.")
            }
            heldFlags.remove(mod.flag)
            modUp.flags = heldFlags
            events.append(modUp)
        }

        return events
    }

    /// Generates private-state Unicode keyboard events, normalizing CRLF and all Unicode newlines to Return,
    /// Tabs to Tab, and chunking UTF-16 code units to <= 20 without splitting surrogate pairs.
    static func makeUnicodeTextEvents(_ text: String) throws -> [CGEvent] {
        let source = makePrivateEventSource()
        var events: [CGEvent] = []
        let maxUniCharsPerEvent = 20

        for ch in text {
            if ch.isNewline {
                events.append(contentsOf: try makeKeyChordEvents(keyCode: 0x24, flags: []))
                continue
            }
            if ch == "\t" {
                events.append(contentsOf: try makeKeyChordEvents(keyCode: 0x30, flags: []))
                continue
            }

            let units = Array(String(ch).utf16)
            var offset = 0
            while offset < units.count {
                var end = min(offset + maxUniCharsPerEvent, units.count)
                // Do not split a UTF-16 surrogate pair across chunk boundaries.
                if end < units.count && end > offset {
                    let trailingUnit = units[end - 1]
                    if trailingUnit >= 0xD800 && trailingUnit <= 0xDBFF {
                        end -= 1
                    }
                }
                if end == offset {
                    end = min(offset + 2, units.count)
                }

                let chunk = Array(units[offset..<end])
                guard let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true),
                      let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false)
                else {
                    throw HelperError(.accessibilityError, "Failed to create Unicode keyboard CGEvent.")
                }
                down.flags = []
                up.flags = []
                chunk.withUnsafeBufferPointer { buf in
                    if let base = buf.baseAddress {
                        down.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: base)
                        up.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: base)
                    }
                }
                events.append(down)
                events.append(up)
                offset = end
            }
        }
        return events
    }
}
