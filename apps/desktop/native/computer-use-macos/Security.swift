import AppKit
import ApplicationServices
import Foundation

enum Security {
    /// Non-bypassable credential vault, password manager, and macOS authentication UI agent blocklist (lowercased).
    static let blockedBundleIds: Set<String> = [
        // macOS system credential / Touch ID / Passkey / Keychain agents & apps
        "com.apple.securityagent",
        "com.apple.localauthentication.uiagent",
        "com.apple.authenticationservicescore.authenticationservicesagent",
        "com.apple.passwords",
        "com.apple.keychainaccess",
        // Password managers
        "com.1password.1password",
        "com.1password.safari",
        "com.1password.1password-helper",
        "com.agilebits.onepassword7",
        "com.agilebits.onepassword7-helper",
        "com.bitwarden.desktop",
        "com.dashlane.dashlanephonefinal",
        "com.dashlane.dashlane",
        "com.lastpass.lastpass",
        "com.nordsec.nordpass",
        "com.nordpass.macos.nordpass",
        "me.proton.pass.electron",
        "me.proton.pass.catalyst",
        "org.keepassxc.keepassxc",
        "in.sinew.enpass-desktop",
        "com.enpass.enpass",
    ]

    /// Bundle ID prefixes for password manager families, helpers, browser extensions, and system auth agents (lowercased).
    static let blockedBundleIdPrefixes: [String] = [
        "com.apple.securityagent",
        "com.apple.localauthentication.",
        "com.apple.authenticationservicescore.",
        "com.1password.",
        "com.agilebits.onepassword",
        "com.bitwarden.",
        "com.dashlane.",
        "com.lastpass.",
        "com.nordpass.",
        "com.nordsec.nordpass",
        "com.enpass.",
        "in.sinew.enpass",
        "com.keepersecurity.",
        "com.strongboxsafe.",
        "me.proton.pass.",
        "org.keepassxc.",
    ]

    /// Blocked application display/localized names (lowercased, including localized macOS system app names).
    static let blockedAppNames: Set<String> = [
        "1password",
        "1password 7",
        "1password 8",
        "bitwarden",
        "dashlane",
        "lastpass",
        "nordpass",
        "proton pass",
        "passwords",
        "密码",
        "keychain access",
        "钥匙串访问",
        "keepassxc",
        "enpass",
        "keeper",
        "keeper password manager",
        "strongbox",
        "securityagent",
        "coreautha",
        "authenticationservicesagent",
    ]

    static let blockedAppNamePrefixes: [String] = [
        "1password ",
        "keepassxc",
        "bitwarden",
        "nordpass",
        "strongbox",
        "dashlane",
        "lastpass",
        "enpass",
        "keeper password",
    ]

    static func isBlocked(bundleId: String?, appName: String? = nil) -> Bool {
        if let bid = bundleId?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !bid.isEmpty {
            if blockedBundleIds.contains(bid) {
                return true
            }
            for prefix in blockedBundleIdPrefixes where bid.hasPrefix(prefix) {
                return true
            }
        }
        if let name = appName?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !name.isEmpty {
            let cleanName = name.hasSuffix(".app") ? String(name.dropLast(4)) : name
            if blockedAppNames.contains(cleanName) {
                return true
            }
            for prefix in blockedAppNamePrefixes where cleanName.hasPrefix(prefix) {
                return true
            }
        }
        return false
    }

    static func assertAppAllowed(_ app: NSRunningApplication) throws {
        let bundleId = app.bundleIdentifier
        let localizedName = app.localizedName
        let bundleFilename = app.bundleURL?.deletingPathExtension().lastPathComponent
        if isBlocked(bundleId: bundleId, appName: localizedName) ||
           isBlocked(bundleId: nil, appName: bundleFilename) {
            let label = bundleId ?? localizedName ?? bundleFilename ?? "unknown"
            throw HelperError(.appBlocked, "Access to password manager, credential vault, or authentication agent '\(label)' is blocked.")
        }
    }

    static func assertAppQueryAllowed(_ query: String, resolvedBundleId: String? = nil) throws {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        if isBlocked(bundleId: resolvedBundleId ?? trimmed, appName: trimmed) {
            let label = resolvedBundleId ?? trimmed
            throw HelperError(.appBlocked, "Access to password manager, credential vault, or authentication agent '\(label)' is blocked.")
        }
    }

    static func assertAppBundleAllowed(
        query: String,
        bundleId: String?,
        bundleName: String?,
        displayName: String?,
        filename: String?
    ) throws {
        try assertAppQueryAllowed(query, resolvedBundleId: bundleId)
        for name in [bundleName, displayName, filename].compactMap({ $0 }) {
            if isBlocked(bundleId: bundleId, appName: name) {
                let label = bundleId ?? name
                throw HelperError(.appBlocked, "Access to password manager, credential vault, or authentication agent '\(label)' is blocked.")
            }
        }
    }

    /// Constant-time string comparison over UTF-8 bytes to verify RPC tokens.
    static func constantTimeEquals(_ lhs: String, _ rhs: String) -> Bool {
        let a = Array(lhs.utf8)
        let b = Array(rhs.utf8)
        var diff: UInt8 = UInt8(truncatingIfNeeded: a.count ^ b.count)
        let maxLen = max(a.count, b.count)
        if maxLen == 0 {
            return true
        }
        for i in 0..<maxLen {
            let byteA = i < a.count ? a[i] : 0
            let byteB = i < b.count ? b[i] : 0
            diff |= byteA ^ byteB
        }
        return diff == 0 && a.count == b.count
    }

    /// Returns true if an accessibility element represents a password/secure text input whose value must be redacted.
    static func isSecureTextElement(
        role: String?,
        subrole: String?,
        roleDescription: String?,
        element: AXUIElement? = nil,
        domIdentifier: String? = nil,
        skipElementLookup: Bool = false
    ) -> Bool {
        let r = (role ?? "").lowercased()
        let sr = (subrole ?? "").lowercased()
        let rd = (roleDescription ?? "").lowercased()

        if r == "axsecuretextfield" || sr == "axsecuretextfield" {
            return true
        }
        if r.contains("password") || sr.contains("password") || sr.contains("secure") {
            return true
        }
        let isFieldLike = r.contains("field") || r.contains("password") || r.contains("search") || r.contains("combo")
        if isFieldLike {
            if rd.contains("secure text") || rd.contains("password") {
                return true
            }
            if let dom = domIdentifier?.lowercased(), dom == "password" {
                return true
            }
            if !skipElementLookup, let el = element {
                if let sub = AXHelper.stringAttribute(el, kAXSubroleAttribute), sub.lowercased().contains("secure") {
                    return true
                }
                if let domType = AXHelper.stringAttribute(el, "AXDOMIdentifier")?.lowercased(),
                   domType == "password" {
                    return true
                }
            }
        }
        return false
    }

    // MARK: - Foreground-Stealing Guard (ForegroundEffect)

    private static let nativeMenuRoles: Set<String> = [
        "AXPopUpButton",
        "AXMenuButton",
    ]

    /// Locale-independent detection of popup/select/combobox controls using structural AX traits
    /// (`AXRole`, `AXSubrole`, `AXHasPopup`, and `kAXShowMenuAction`) instead of localized role descriptions.
    /// Inside web content (`AXWebArea`), HTML `<button>` elements (which Chromium exposes with `AXShowMenu`
    /// and no `AXPress`), ARIA comboboxes (`AXComboBox`), and `AXHasPopup` controls render in-DOM without
    /// opening a native macOS `NSMenu`; only `AXPopUpButton` / `AXMenuButton` (e.g. native `<select>`) steal focus.
    static func isPopupOrSelectElement(_ element: AXUIElement) -> Bool {
        let attrs = AXHelper.copyMultipleAttributes(
            element,
            [kAXRoleAttribute, kAXSubroleAttribute, "AXHasPopup"]
        )
        let role = AXHelper.extractString(attrs[kAXRoleAttribute]) ?? ""
        if nativeMenuRoles.contains(role) {
            return true
        }

        let inWeb = isInsideWebArea(element)
        if inWeb {
            return false
        }

        if role == "AXComboBox" {
            return true
        }

        let subrole = (AXHelper.extractString(attrs[kAXSubroleAttribute]) ?? "").lowercased()
        if subrole.contains("popup") || subrole.contains("combobox") {
            return true
        }

        if let rawPopup = attrs["AXHasPopup"] {
            if let boolVal = AXHelper.extractBool(rawPopup), boolVal {
                return true
            }
            if let strVal = AXHelper.extractString(rawPopup)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
               !strVal.isEmpty, strVal != "false", strVal != "none", strVal != "0" {
                return true
            }
        }

        if role == kAXButtonRole || role == "AXMenuBarItem" {
            let actions = AXHelper.actionNames(element)
            if actions.contains(kAXShowMenuAction) && !actions.contains(kAXPressAction) {
                return true
            }
        }

        return false
    }

    /// Detects native macOS buttons/menu items whose short label ends with `…` or `...`,
    /// indicating a modal dialog or sheet. Excludes `AXLink` and all web DOM content inside `AXWebArea`.
    static func isEllipsisDialogTrigger(_ element: AXUIElement) -> Bool {
        let attrs = AXHelper.copyMultipleAttributes(
            element,
            [kAXRoleAttribute, kAXTitleAttribute, kAXDescriptionAttribute]
        )
        let role = AXHelper.extractString(attrs[kAXRoleAttribute]) ?? ""
        let nativeTriggerRoles: Set<String> = ["AXButton", "AXMenuItem", "AXMenuBarItem"]
        guard nativeTriggerRoles.contains(role) else { return false }

        // Exclude web DOM content where ellipses frequently denote truncated link/button text.
        if isInsideWebArea(element) {
            return false
        }

        let candidates = [
            AXHelper.extractString(attrs[kAXTitleAttribute]),
            AXHelper.extractString(attrs[kAXDescriptionAttribute]),
        ].compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }

        for label in candidates {
            guard label.count <= 64 else { continue }
            if label.hasSuffix("\u{2026}") || label.hasSuffix("...") {
                return true
            }
        }
        return false
    }

    private static func isInsideWebArea(_ element: AXUIElement) -> Bool {
        var current: AXUIElement? = AXHelper.elementAttribute(element, kAXParentAttribute)
        var hops = 0
        while let node = current, hops < 128 {
            hops += 1
            let role = AXHelper.stringAttribute(node, kAXRoleAttribute) ?? ""
            if role == "AXWebArea" {
                return true
            }
            if role == kAXWindowRole || role == kAXApplicationRole {
                return false
            }
            current = AXHelper.elementAttribute(node, kAXParentAttribute)
        }
        return false
    }

    static func assertBackgroundClickAllowed(
        mouseButton: String,
        modifiers: [String],
        element: AXUIElement?,
        restoreWindow: Bool
    ) throws {
        guard !restoreWindow else { return }

        if mouseButton == "right" {
            throw HelperError(
                .backgroundUnavailable,
                "Right-click opens a context menu that steals focus. Nothing was sent. Ask the user before retrying with restoreWindow: true."
            )
        }
        if modifiers.contains("ctrl") {
            throw HelperError(
                .backgroundUnavailable,
                "Control-click opens a context menu that steals focus. Nothing was sent. Ask the user before retrying with restoreWindow: true."
            )
        }
        if let el = element {
            if isPopupOrSelectElement(el) {
                throw HelperError(
                    .backgroundUnavailable,
                    "Clicking a popup/menu/combobox/select control steals focus; use setValue if supported. Nothing was sent. Ask the user before retrying with restoreWindow: true."
                )
            }
            if isEllipsisDialogTrigger(el) {
                throw HelperError(
                    .backgroundUnavailable,
                    "Clicking a button ending with '...' or '\u{2026}' opens a modal dialog or sheet. Nothing was sent. Ask the user before retrying with restoreWindow: true."
                )
            }
        }
    }

    static func assertBackgroundSecondaryActionAllowed(
        resolvedAction: String,
        element: AXUIElement,
        restoreWindow: Bool
    ) throws {
        guard !restoreWindow else { return }
        let lower = resolvedAction.lowercased()
        if lower == "axshowmenu" || lower == "show menu" || lower == "showmenu" {
            throw HelperError(
                .backgroundUnavailable,
                "AXShowMenu opens a context menu that steals focus. Nothing was sent. Ask the user before retrying with restoreWindow: true."
            )
        }
        if isPopupOrSelectElement(element) {
            throw HelperError(
                .backgroundUnavailable,
                "Secondary actions on popup/menu/combobox controls steal focus; use setValue if supported. Nothing was sent. Ask the user before retrying with restoreWindow: true."
            )
        }
    }

    static func assertBackgroundDragAllowed(element: AXUIElement?, restoreWindow: Bool) throws {
        guard !restoreWindow else { return }
        if let el = element, isPopupOrSelectElement(el) {
            throw HelperError(
                .backgroundUnavailable,
                "Dragging a popup/menu/combobox control steals focus. Nothing was sent. Ask the user before retrying with restoreWindow: true."
            )
        }
    }

    static func assertSetValueAllowed(app: NSRunningApplication, element: AXUIElement) throws {
        if app.bundleIdentifier?.lowercased() == "com.apple.finder" {
            let role = AXHelper.stringAttribute(element, kAXRoleAttribute) ?? ""
            if role == kAXTextFieldRole {
                // Walk ancestors to see if this text field lives inside a file list/outline/browser/icon container.
                var current: AXUIElement? = element
                var hops = 0
                while let node = current, hops < 10 {
                    hops += 1
                    current = AXHelper.elementAttribute(node, kAXParentAttribute)
                    guard let parent = current else { break }
                    let pRole = AXHelper.stringAttribute(parent, kAXRoleAttribute) ?? ""
                    if pRole == "AXToolbar" || pRole == "AXSheet" || pRole == "AXDialog" {
                        return
                    }
                    if pRole == "AXOutline" || pRole == "AXTable" || pRole == "AXBrowser" || pRole == "AXList" {
                        throw HelperError(
                            .valueNotSettable,
                            "setValue on Finder filename fields is blocked because accessibility writes do not safely rename files on disk."
                        )
                    }
                }
            }
        }
    }

    /// Defense-in-depth macOS destructive and system shortcut blocklist.
    static func assertShortcutAllowed(modifiers: Set<String>, normalizedKey: String, allowSystemShortcut: Bool) throws {
        guard !allowSystemShortcut else { return }
        let blocked: Bool
        switch normalizedKey {
        case "q":
            blocked = modifiers == ["cmd"]
                || modifiers == ["cmd", "ctrl"]
                || modifiers == ["cmd", "shift"]
                || modifiers == ["cmd", "alt", "shift"]
        case "escape":
            blocked = modifiers == ["cmd", "alt"]
                || modifiers == ["cmd", "alt", "shift"]
        case "backspace":
            blocked = modifiers == ["cmd", "shift"]
                || modifiers == ["cmd", "alt", "shift"]
        default:
            blocked = false
        }
        if blocked {
            throw HelperError(
                .systemShortcutBlocked,
                "System shortcut is blocked by default; pass allowSystemShortcut: true if explicitly requested."
            )
        }
    }
}
