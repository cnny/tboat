# TBoat Desktop v6.1 Redesign Specification — Harbor Atelier

> **Visual Source of Truth**: Generated via Gemini Banana 3 (`docs/redesign-mockups/`)
> - Light Chat Workspace + Inspector: `docs/redesign-mockups/01-chat-workspace-light.png`
> - Dark Welcome Launchpad: `docs/redesign-mockups/02-chat-welcome-dark.png`
> - Light Team Requirement Delivery Pipeline + 420px Inspector (v6.1): `docs/redesign-mockups/03-team-requirement-pipeline-light.png`
> - Light Team Workload & Member Capacity Matrix (v6.1): `docs/redesign-mockups/05-team-requirement-workload-light.png`
> - Light Full-Page Settings (Appearance): `docs/redesign-mockups/04-settings-skills-light.png`
>
> **Scope**: `@tboat/design-system` (`packages/design-system/**`) and `@tboat/desktop` renderer (`apps/desktop/src/renderer/**`). Zero changes to Electron main `trafficLightPosition: { x: 16, y: 15 }`.

---

## 1. Visual Direction & Core Architectural Upgrades (v5 → v6)

TBoat Desktop v6 evolves **Harbor Atelier** into a crisp, ultra-calm, native macOS Sequoia architectural workbench (in the craft register of Linear, Craft, and Raycast) while preserving TBoat's maritime-architectural identity and all 9 user-selectable skins.

### Key Problems Eliminated from Baseline Audit
1. **macOS Traffic-Light Border Collision**: Electron places macOS traffic lights at `{ x: 16, y: 15 }` (3 dots spanning `x = 16..68px`, `y = 15..27px`), extending `20px` past the `48px` `ActivityRail`. Previously, `data-shell="deck"` drew a vertical `1px` border at `x = 48px` that sliced straight between the yellow and green traffic lights.
2. **Shell Jumping (`inset` vs `deck`)**: Switching between Chat (sidebar open), Settings, and full-width views (Board, Skills, Memories, Group Chat, or collapsed Chat) snapped `.tboat-main` between a rounded floating card and a flat edge-to-edge sheet.
3. **Muddy Light Surface Hierarchy**: Previously `--bg-canvas` (`#f8fafb`) barely separated from `--bg-elevated` (`#fcfdfe`), while `--bg-card` (`#f2f6f8`) sat darker than the canvas. Lifting `--bg-canvas` to crisp gallery white `#ffffff` over a sunlit mineral limestone outer hull `#eceff3` creates immediate figure-ground clarity.
4. **Hardcoded Colors, Raw Pixel Sizes & WCAG Contrast Leaks**: Eliminates 47× `text-[var(--accent)]` misuses (should be `text-[var(--accent-ink)]`), dark-mode `bg-[var(--brand)] text-white` unreadable buttons, raw `text-[10px]` / `text-[11px]` / `text-[16px]` / `text-[17px]` overrides, inconsistent `pl-[36px]` / `pl-[40px]` / `pl-[42px]` traffic-light hacks, inconsistent modal headers, and Harbor-only hardcoded `--parallax-veil` leaking into all 9 skins.
5. **Sidebar & Toolbar Clutter**: Removes duplicated Notifications & Memories links from `Sidebar` footer (they live right next to it in `ActivityRail`), unifies Settings nav width with Chat Sidebar width (`248px`), replaces narrow personal-style Kanban cards in `RequirementBoardView` with a genuine **Team Requirement Management Workspace** (`Pipeline` Delivery Matrix default + `Workload` Capacity Matrix + upgraded `Board` Team Standup view), and pairs it with a `420px` Team Collaboration Inspector (`Details | Group Chat`).

---

## 2. Color System & Surface Ladder

### 2.1 Default Skin: `harbor` (WCAG AA Mathematically Verified ≥ 4.5:1)

| Token | Light (`:root`) | Dark (`.dark`) | Architectural Role |
| :--- | :--- | :--- | :--- |
| `--bg-rail` | `#eceff3` | `#090e14` | Outer macOS window hull (left rail, seamless top toolbar in full-width views, bottom status bar) |
| `--bg-sidebar` | `#eceff3` | `#090e14` | Collapsible Chat Sidebar & Settings Navigation Rail (merges seamlessly with `--bg-rail`) |
| `--bg-canvas` | `#ffffff` | `#0f161f` | **Floating Inset Workspace Sheet** (pure gallery white light / elevated obsidian-marine ink dark) |
| `--bg-recessed` | `#f7f9fb` | `#0c1219` | Docked right Inspector, Requirement Split Drawer, Right Activity Rail, secondary tables |
| `--bg-card` | `#f8fafc` | `#141d28` | `StudioGroupCard`, Kanban column troughs, diff/code card body, structured bot cards |
| `--bg-subtle` | `#f1f5f8` | `#1b2634` | User message bubble, inactive segmented track, inline code chip, quiet counters |
| `--bg-elevated` | `#ffffff` | `#182330` | Floating Composer dock, popovers, dropdowns, active segmented thumb, Kanban cards, inputs |
| `--bg-hover` | `rgba(15, 26, 36, 0.048)` | `rgba(214, 232, 248, 0.055)` | Quiet list item & ghost button hover |
| `--bg-active` | `#e4f2f6` | `rgba(56, 178, 212, 0.14)` | Selected nav row, active rail button tile, selected board card tint |
| `--border-hairline` | `#e3e8ee` | `rgba(214, 232, 248, 0.08)` | Primary structural `1px` dividers, floating sheet border, card border |
| `--border-control` | `#d4dce4` | `rgba(214, 232, 248, 0.13)` | Inputs, selects, Composer dock, popovers |
| `--border-active` | `#b9dce7` | `rgba(56, 178, 212, 0.34)` | Active navigation item outline, selected card highlight |
| `--border-strong` | `#b3c1ce` | `rgba(214, 232, 248, 0.22)` | Control hover border & subtle emphasis |
| `--ink-primary` | `#0f1a24` | `#edf3f8` | Headings, body prose, primary labels (`17.6:1` L / `16.3:1` D on canvas) |
| `--ink-secondary` | `#435567` | `#a4b8ca` | Secondary text, inactive nav labels (`7.7:1` L / `8.9:1` D on canvas) |
| `--ink-muted` | `#586b7e` | `#7c93a8` | Metadata, hints, timestamps (`5.5:1` L / `4.77:1` on rail / `5.7:1` D on canvas) |
| `--accent` | `#0b6380` | `#38b2d4` | Single interactive accent: primary CTAs, active pill indicator, ON switch, Send CTA |
| `--accent-hover` | `#085069` | `#4fc2e2` | Primary CTA hover |
| `--accent-fg` | `#ffffff` | `#06131b` | Foreground text/icon on `--accent` (`6.75:1` L / `7.60:1` D) |
| `--accent-ink` | `#09526b` | `#7ad7f0` | **All accent-colored text & icons** on light/dark surfaces (`8.6:1` L / `11.1:1` D) |
| `--accent-soft` | `rgba(11, 99, 128, 0.09)` | `rgba(56, 178, 212, 0.14)` | Soft accent wash & focus aura |
| `--accent-ring` | `rgba(11, 99, 128, 0.22)` | `rgba(56, 178, 212, 0.32)` | Keyboard focus ring, text selection, blockquote bar |
| `--switch-on` | `#0b6380` | `#38b2d4` | Checked switch track |
| `--switch-off` | `#cbd5df` | `#26384a` | Unchecked switch track |
| `--switch-thumb` | `#ffffff` | `#f4f8fb` | Checked switch thumb |
| `--switch-thumb-off` | `#ffffff` | `#91a8be` | Unchecked switch thumb |
| `--brand-gradient` | `linear-gradient(135deg, #1b83a3 0%, #0b6380 55%, #083d54 100%)` | `linear-gradient(135deg, #5ecae8 0%, #2492b3 55%, #0c4d69 100%)` | TBoat brand squircle badge |
| `--glass-bg` | `rgba(255, 255, 255, 0.84)` | `rgba(24, 35, 48, 0.82)` | Frosted floating Composer & overlays |
| `--glass-border` | `rgba(255, 255, 255, 0.88)` | `rgba(214, 232, 248, 0.12)` | Top `1px` specular inner highlight |
| `--glass-blur` | `blur(20px) saturate(1.4)` | `blur(20px) saturate(1.35)` | `backdrop-filter` for floating overlays only |
| `--deck-highlight` | `rgba(255, 255, 255, 0.92)` | `rgba(214, 232, 248, 0.06)` | Top `1px` inner edge crispness on floating sheet & cards |
| `--scrollbar-thumb` | `rgba(15, 26, 36, 0.18)` | `rgba(214, 232, 248, 0.18)` | Hover-revealed thin scrollbar |
| `--scrollbar-thumb-hover` | `rgba(15, 26, 36, 0.34)` | `rgba(214, 232, 248, 0.34)` | Active scrollbar hover |

### 2.2 Elevation Ladder (Subtle, Architectural, Never Muddy)
- **Light (`sh = 15, 26, 36`)**:
  - `--elev-xs`: `0 1px 2px rgba(15, 26, 36, 0.04)`
  - `--elev-sm`: `0 1px 2px rgba(15, 26, 36, 0.04), 0 4px 12px -4px rgba(15, 26, 36, 0.06)` (Floating Inset Sheet)
  - `--elev-md`: `0 2px 6px -2px rgba(15, 26, 36, 0.06), 0 12px 28px -10px rgba(15, 26, 36, 0.11)` (Floating Composer Dock)
  - `--elev-lg`: `0 6px 16px -4px rgba(15, 26, 36, 0.08), 0 22px 48px -14px rgba(15, 26, 36, 0.16)` (Popovers & Command Palette)
  - `--elev-xl`: `0 12px 28px -6px rgba(15, 26, 36, 0.10), 0 36px 84px -18px rgba(15, 26, 36, 0.22)` (Modals)
- **Dark (`3, 8, 14`)**:
  - `--elev-xs`: `0 1px 2px rgba(2, 6, 12, 0.38)`
  - `--elev-sm`: `0 1px 2px rgba(2, 6, 12, 0.34), 0 6px 16px -4px rgba(2, 6, 12, 0.44)`
  - `--elev-md`: `0 3px 10px -2px rgba(2, 6, 12, 0.44), 0 14px 32px -10px rgba(2, 6, 12, 0.56)`
  - `--elev-lg`: `0 8px 18px -4px rgba(2, 6, 12, 0.52), 0 26px 56px -14px rgba(2, 6, 12, 0.66)`
  - `--elev-xl`: `0 12px 28px -5px rgba(2, 6, 12, 0.58), 0 42px 90px -18px rgba(2, 6, 12, 0.74)`

### 2.3 Preserving & Upgrading All 9 Skins (`packages/design-system/scripts/gen-skins.py`)
Keep all 9 skins (`harbor`, `iris`, `coral`, `rose`, `terracotta`, `pine`, `ink`, `amber`, `graphite`) and enforce these generator upgrades:
1. **Crisp Gallery Canvas vs Outer Hull Separation**: Across all 7 `NEUTRALS` families (`harbor`, `cool`, `neutral`, `github`, `rose`, `clay`, `paper`), lift light `canvas` to `#ffffff` (or ultra-clean `#fdfdff` / `#fffdfd` / `#fefdfb` / `#fcfdfc`) and lighten `card` to a whisper tint (`#f8fafc` etc.) while keeping `rail` ~6–7% darker (`#eceff3` etc.) so EVERY skin gets clean floating-sheet depth.
2. **Dynamic Skin-Matched Parallax Veil**: Replace hardcoded Harbor `rgba(244, 248, 251, ...)` / `rgba(10, 20, 30, ...)` in `light_vars()` and `dark_vars()` with values computed from `hex_to_rgb(n['canvas'])`:
   - Light: `--parallax-veil: rgba(r, g, b, 0.86)`, `--parallax-veil-mid: rgba(r, g, b, 0.44)`
   - Dark: `--parallax-veil: rgba(r, g, b, 0.76)`, `--parallax-veil-mid: rgba(r, g, b, 0.36)`
3. **Scrollbar Tokens**: Emit `--scrollbar-thumb` and `--scrollbar-thumb-hover` per skin/mode from `n['shadow']` (light) and `n['line']` (dark) and consume them in `tokens.css` (removing hardcoded `rgba(120, 120, 132, ...)`).
4. **Expanded Automated WCAG AA Gate**: Keep `audit_wcag()` checking `ink1/canvas >= 7.0`, `ink2/canvas >= 4.5`, `ink3/canvas >= 4.5`, `ink3/rail >= 4.5`, `ink/canvas >= 4.5`, `fg/accent >= 4.5`, and add `ink3/active >= 4.5` (light) + `ink1/card >= 7.0`.
5. **Sync `GeneralAppearanceTabs.tsx` Swatches**: Update `SKIN_OPTIONS` hex values in `GeneralAppearanceTabs.tsx` to match the upgraded `gen-skins.py` output verbatim.

---

## 3. Typography, Spacing, Radii & Motion Discipline

### 3.1 Typography (Strict Semantic Token Discipline)
- **Display**: `--font-display` (`Space Grotesk Variable`, fallback `Inter Variable`, PingFang SC) — used ONLY for `TBoat` wordmark, view titles, welcome headline, and Markdown `h1–h4`.
- **UI & Prose**: `--font-sans` (`Inter Variable`, PingFang SC) with `cv02 cv03 cv04 cv11 ss03`.
- **Code & Tabular**: `--font-mono-user` (user-configurable) + `tabular-nums` for counts, timestamps, quotas, diff line numbers.
- **Scale** (all `rem`, scales cleanly with `:root[data-font-size='sm'|'md'|'lg']`):
  - `text-micro` (`11px / 1.35`) — status bar, badges, keycaps, section headers, timestamps, counts (**minimum allowed font size; replace every `text-[10px]` and `text-[11px]` across the codebase with `text-micro`**)
  - `text-caption` (`12px / 1.45`) — hints, descriptions, metadata, compact controls, code/diff lines
  - `text-body-sm` (`13px / 1.45`) — primary desktop UI (nav rows, buttons, inputs, settings rows, board card titles)
  - `text-body` (`14px / 1.62`) — chat prose, Markdown, composer input, view header titles
  - `text-title-sm` (`15px / 1.40`) — modal titles, drawer titles, TBoat brand wordmark
  - `text-title` (`17px / 1.35`) — empty state & prominent card titles (replaces raw `text-[16px]` / `text-[17px]`)
  - `text-kpi` (`20px / 1.25`), `text-display` (`22px / 1.25`), `text-display-lg` (`28px / 1.20`)
- **Copy Craft**: Use **sentence case** for navigation labels, section headers, and table headers (never tracked-out `ALL CAPS` kickers or eyebrow tags).

### 3.2 Density Calibration (Fix Boot Layout Shift)
Make `:root` defaults in `tokens.css` **identical** to `:root[data-density='comfortable']` so booting before JS sets `data-density` never shifts layout:
- `--sidebar-item-py`: `0.375rem` (`6px`) | compact `0.25rem` (`4px`) | spacious `0.4375rem` (`7px`)
- `--msg-stack-gap`: `1.5rem` (`24px`) | compact `1rem` (`16px`) | spacious `1.75rem` (`28px`)
- `--chat-pad-y`: `1.5rem` (`24px`) | compact `1rem` (`16px`) | spacious `1.75rem` (`28px`)
- `--panel-pad-x`: `1.5rem` (`24px`) | compact `1rem` (`16px`) | spacious `1.75rem` (`28px`)
- `--panel-pad-y`: `1.125rem` (`18px`) | compact `0.75rem` (`12px`) | spacious `1.25rem` (`20px`)
- `--card-pad`: `1rem` (`16px`) | compact `0.75rem` (`12px`) | spacious `1.125rem` (`18px`)
- `--section-gap`: `1.375rem` (`22px`) | compact `0.875rem` (`14px`) | spacious `1.5rem` (`24px`)
- `--list-gap`: `0.375rem` (`6px`) | compact `0.25rem` (`4px`) | spacious `0.5rem` (`8px`)

### 3.3 Radii Hierarchy
- `6px` (`rounded-md` / `--radius-sm`): keycaps, compact inline badges, micro icon buttons
- `8px` (`--radius-md`): standard buttons, sidebar/nav items, inputs, selects, segmented items
- `12px` (`rounded-xl` / `--radius-lg`): `StudioGroupCard`, Kanban cards, code/diff blocks, popovers, dropdown menus
- `14px` (`--radius-sheet: 0.875rem`): **Floating Inset Workspace Sheet** (`.tboat-sheet` / `.tboat-main`)
- `18px` (`--radius-composer: 1.125rem`): **Floating Frosted Composer Dock** (`.studio-composer` — remove `!important` and let components use `.studio-composer` cleanly!)
- `16px` (`rounded-2xl`): User chat bubbles, modal dialogs, Command Palette (`rounded-2xl` unified across all modals)

---

## 4. Unified Floating Inset Shell & macOS Chrome Geometry

### 4.1 Chrome Geometry Tokens (`tokens.css`)
```css
--chrome-rail-w: 48px;              /* Far-left primary ActivityRail */
--chrome-right-rail-w: 40px;        /* Far-right Inspector Tool Rail (sleek, matches mockups) */
--chrome-sidebar-w: 248px;          /* Unified default width for BOTH Chat Sidebar & Settings Nav */
--chrome-header-h: 44px;            /* Unified workspace & toolbar header height */
--chrome-modal-header-h: 48px;      /* Unified modal dialog header height */
--chrome-statusbar-h: 26px;         /* Subtle bottom StatusBar height */
--chrome-mac-inset: 84px;           /* Total clearance from window left edge (traffic lights end at 68px + 16px pad) */
--chrome-mac-after-rail: 36px;      /* Clearance inside the element immediately right of ActivityRail: 48 + 36 = 84px */
--radius-sheet: 14px;               /* Floating Inset Workspace Sheet radius */
```

### 4.2 Exact macOS Traffic-Light-Safe Shell Architecture (Zero Border Collisions, Zero Shell Jumps!)
Electron sets `titleBarStyle: 'hiddenInset'` and `trafficLightPosition: { x: 16, y: 15 }` (dots occupy `x = 16..68px`, `y = 15..27px`, vertical center `y = 21px`, centered cleanly inside `0..44px`).

**Rule: EVERY view uses the Floating Inset Workspace Sheet — NEVER draw a vertical border at `x = 48px` in the `y = 0..44px` band!**

Two harmonious spatial modes that share the **exact same outer hull (`--bg-rail`) and floating sheet (`.tboat-sheet`)**:

1. **Sidebar-Open Views (`Chat` with sidebar expanded, `Settings`)** — `data-shell="sidebar"`:
   - Left `ActivityRail` (`48px`, `--bg-rail`) + Left `Sidebar` or `SettingsNav` (`248px`, `--bg-rail`) form one unbroken outer hull (`x = 0..296px`).
   - macOS traffic lights (`x = 16..68px, y = 15..27px`) float effortlessly inside the unbroken `44px` top drag zone; `TBoatBadge` + `TBoat` wordmark start cleanly at `pl-[var(--chrome-mac-after-rail)]` (`36px` inside Sidebar/SettingsNav → `x = 84px`).
   - To the right (`x = 296px..end`), `.tboat-main` / `.tboat-settings-main` floats as a single **Floating Inset Workspace Sheet**:
     `margin: 8px 8px 4px 0; border-radius: var(--radius-sheet); border: 1px solid var(--border-hairline); background: var(--bg-canvas); box-shadow: inset 0 1px 0 var(--deck-highlight), var(--elev-sm); overflow: hidden;`
   - In `Chat`, the docked `InspectorDrawer` and `40px` `RightActivityRail` sit cleanly inside the right edge of the floating canvas separated by a single crisp `1px solid var(--border-hairline)` divider (exactly as in Mockups 01 & 02).

2. **Full-Width Views (`RequirementBoardView`, `SkillsView`, `MemoryView`, `GroupChatView`, and `Chat` when sidebar is collapsed)** — `data-shell="full"`:
   - Left `ActivityRail` (`48px`, `--bg-rail`) stays pinned on the far left with **no right border** (`border-right: none`).
   - The right workspace column (`flex-1 flex flex-col min-w-0 bg-[var(--bg-rail)]`) renders:
     - **Top Seamless `44px` Hull Toolbar** (`.tboat-hull-header`, `height: var(--chrome-header-h)`, `background: var(--bg-rail)`, `border-bottom: none`, `pl-[var(--chrome-mac-after-rail)]` on macOS → starts at `x = 84px`, zero vertical line slicing between yellow and green traffic lights!). Holds the view title, view switcher/filters, and primary CTA (exactly as in Mockup 03).
     - **Floating Inset Body Sheet** (`.tboat-sheet`, `flex-1 min-h-0 margin: 0 8px 4px 0; border-radius: var(--radius-sheet); border: 1px solid var(--border-hairline); background: var(--bg-canvas); box-shadow: inset 0 1px 0 var(--deck-highlight), var(--elev-sm); overflow: hidden;`).
   - Bottom `StatusBar` (`26px`, `--bg-rail`, `border-top: none`) spans the full width cleanly beneath the floating sheet in BOTH modes.

**Result**: Switching between `Chat`, collapsed `Chat`, `Board`, `Skills`, `Memories`, `Group Chat`, and `Settings` preserves the **exact same 14px floating gallery sheet**, **exact 44px top rhythm**, **exact 48px left rail**, **exact 26px status bar**, and **zero traffic-light border collisions**.

---

## 5. Track-by-Track Engineering Specifications (Tracks A–E)

### Track A — Design System & Global CSS
**Owned files**: `packages/design-system/scripts/gen-skins.py`, `packages/design-system/src/tokens.css`, `packages/design-system/src/skins.css`, `packages/design-system/src/surfaces.css`, `packages/design-system/src/prose.css`, `packages/design-system/src/motion.css`, `packages/design-system/DESIGN.md`, `apps/desktop/src/renderer/styles.css`.

1. **`gen-skins.py` → regenerate `tokens.css` & `skins.css`**:
   - Update `harbor` Light & Dark tokens to the exact v6 table in §2.1.
   - Upgrade all other 6 `NEUTRALS` families (`cool`, `neutral`, `github`, `rose`, `clay`, `paper`) with crisp gallery light `canvas` (`#ffffff` / ultra-light tint), airy `card` (`#f8fafc`-equivalent), distinct `rail` (~6–7% deeper), and deeper mineral dark hulls.
   - Compute `--parallax-veil` and `--parallax-veil-mid` dynamically per skin from `n['canvas']` RGB (fixes Harbor blue-grey leak into warm skins).
   - Emit `--scrollbar-thumb` and `--scrollbar-thumb-hover` per skin/mode.
   - Add `ink3/active >= 4.5` (light) and `ink1/card >= 7.0` to `audit_wcag()` and run `python3 packages/design-system/scripts/gen-skins.py` so `tokens.css` and `skins.css` pass 100% WCAG AA.
2. **`tokens.css`**:
   - Update chrome geometry tokens to §4.1 (`--chrome-right-rail-w: 40px`, `--chrome-sidebar-w: 248px`, `--chrome-modal-header-h: 48px`, `--chrome-statusbar-h: 26px`, `--chrome-mac-inset: 84px`, `--chrome-mac-after-rail: 36px`, `--radius-sheet: 0.875rem`, `--radius-composer: 1.125rem`).
   - Align `:root` density tokens identically to `:root[data-density='comfortable']` (eliminates boot layout shift).
   - Replace hardcoded `rgba(120, 120, 132, ...)` scrollbar colors with `var(--scrollbar-thumb)` / `var(--scrollbar-thumb-hover)` without `!important`.
3. **`surfaces.css`**:
   - `.studio-composer`: remove `!important` on `border-radius`, use `border-radius: var(--radius-composer); background-color: var(--glass-bg); border: 1px solid var(--border-control); box-shadow: inset 0 1px 0 var(--glass-border), var(--elev-md);` with clean focus ring `0 0 0 3px var(--accent-soft)`.
   - `.studio-brand-tile`: use `color: #ffffff` or `var(--accent-fg)` with explicit contrast-safe white glyph (`brightness-0 invert` on dark gradient tiles).
   - Add `.studio-pill-action` for subtle frosted/elevated welcome starter prompt pills (so `ChatCanvas` stops misusing heavy `.studio-popover` modal shadows on inline pills!).
   - Add `.tboat-sheet` shared utility class for the Floating Inset Workspace Sheet (`border-radius: var(--radius-sheet); border: 1px solid var(--border-hairline); background-color: var(--bg-canvas); box-shadow: inset 0 1px 0 var(--deck-highlight), var(--elev-sm);`).
4. **`apps/desktop/src/renderer/styles.css`**:
   - Replace `[data-shell='inset']` / `[data-shell='deck']` split with unified `[data-shell='sidebar']` and `[data-shell='full']` rules matching §4.2:
     - `[data-shell='sidebar'] .tboat-main, [data-shell='sidebar'] .tboat-settings-main`: `margin: 8px 8px 4px 0; border-radius: var(--radius-sheet); border: 1px solid var(--border-hairline); box-shadow: inset 0 1px 0 var(--deck-highlight), var(--elev-sm);`
     - `[data-shell='full'] .tboat-main`: `margin: 0; border: none; border-radius: 0; background: var(--bg-rail); box-shadow: none;` — and inside each full-width view, its `<header className="tboat-hull-header">` stays seamless in `--bg-rail` while its body container `<div className="tboat-sheet">` gets `margin: 0 8px 4px 0; border-radius: var(--radius-sheet); border: 1px solid var(--border-hairline); background: var(--bg-canvas); box-shadow: inset 0 1px 0 var(--deck-highlight), var(--elev-sm);`!
   - Update `packages/design-system/DESIGN.md` header/tables to reflect v6 tokens & unified shell.

---

### Track B — App Shell & Chrome
**Owned files**: `App.tsx`, `ActivityRail.tsx`, `Sidebar.tsx`, `RightActivityRail.tsx`, `StatusBar.tsx`, `InspectorDrawer.tsx`, `BrowserPanel.tsx`, `StudioControls.tsx`, `CommandPalette.tsx`, `QuotaPopover.tsx`, `NotificationCenterPopover.tsx`, `Motion.tsx`, `Toast.tsx`.

1. **`App.tsx`**:
   - Replace `const insetShell = settingsModalOpen || (activeView === 'chat' && !sidebarCollapsed)` with `const shellMode = (settingsModalOpen || (activeView === 'chat' && !sidebarCollapsed)) ? 'sidebar' : 'full'` and pass `data-shell={shellMode}` on the root container.
   - Remove unused `railTopBarSurface` dead code passed to `ActivityRail`.
   - Ensure `InspectorDrawer` and `RightActivityRail` render inside the right side of the floating `.tboat-main` sheet (or unified `.tboat-sheet` when sidebar is collapsed) so the right rail is always cleanly framed inside the rounded floating canvas as shown in Mockups 01 & 02.
2. **`ActivityRail.tsx`**:
   - Remove dead ternary on `.tboat-rail-top` (`bg-[var(--bg-rail)]` unconditionally).
   - Standardize icon sizes: `size-[17px]` uniformly across top & bottom icons inside `size-[34px]` (`rounded-[9px]`) buttons; active left indicator pill `w-[3px] top-[7px] bottom-[7px] -left-[7px] rounded-r-full bg-[var(--accent)]`.
   - Keep zero right border so it melts seamlessly into Sidebar / top hull toolbar.
3. **`Sidebar.tsx`**:
   - Default width `DEFAULT_SIDEBAR_WIDTH = 248` (`--chrome-sidebar-w`).
   - Header padding: `isMac ? 'pl-[var(--chrome-mac-after-rail)]' : 'pl-3.5'` (replaces hardcoded `pl-[36px]`), `border-b-0`.
   - Top Search + New Chat row: `h-[34px]` crisp white/elevated search pill (`rounded-[9px]`, `Search...`, `⌘K` keycap) + `size-[34px]` primary `--accent` `+` button (`rounded-[9px]`).
   - **Declutter bottom footer**: Remove duplicated Notifications (`lines 907-925`) and Memories (`lines 926-942`) rows from `Sidebar.tsx` (both already live directly beside it in `ActivityRail`!). Keep ONLY the refined bottom **Workspace / Space Switcher card** (`rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-elevated)]/85 hover:bg-[var(--bg-elevated)] shadow-xs px-2.5 h-10`) matching Mockups 01 & 02.
   - Use `text-[var(--accent-ink)]` on active session row (`studio-nav-active`) with subtle colored active dot as in Mockup 01.
4. **`RightActivityRail.tsx`**:
   - Width `w-[var(--chrome-right-rail-w)]` (`40px`), `bg-[var(--bg-recessed)]`, `border-l border-[var(--border-hairline)]`.
   - Remove the awkward floating stub bottom hairline (`lines 97-100`); use a clean full-width `border-b border-[var(--border-hairline)]` matching the adjacent `44px` Inspector header.
   - Replace raw `text-[10px]` badge (`line 123`) with `text-micro` (`11px`, `h-4 min-w-4 px-1`).
5. **`StatusBar.tsx`**:
   - Height `h-[var(--chrome-statusbar-h)]` (`26px`), seamless `bg-[var(--bg-rail)] border-t-0 px-3.5 text-micro text-[var(--ink-muted)] tabular-nums`.
   - Clean quiet typography matching Mockups 01–04 (`● Codex Ready · feat/branch` left; quota + workspace status + version right).
6. **`InspectorDrawer.tsx`, `BrowserPanel.tsx`, `QuotaPopover.tsx`, `NotificationCenterPopover.tsx`**:
   - `InspectorDrawer`: surface `bg-[var(--bg-recessed)]`, crisp `44px` header (`border-b border-[var(--border-hairline)]`), clean modified-files list (`bg-[var(--bg-card)]` diff cards with soft emerald `+` and rose `-` counters), refined bottom git commit form (`bg-[var(--bg-recessed)] border-t border-[var(--border-hairline)]`), replace raw `text-[10px]` (`line 1587`) with `text-micro`.
   - `BrowserPanel.tsx` & `QuotaPopover.tsx`: replace ALL raw `text-[10px]` / `text-[11px]` with `text-micro`.
   - `NotificationCenterPopover.tsx`: unify header height from `h-10` to `h-[var(--chrome-header-h)]` (`44px`).
7. **`StudioControls.tsx`**:
   - `StudioGroupCard`: refine radius to `rounded-xl` (`12px`), `bg-[var(--bg-card)] border border-[var(--border-hairline)] shadow-xs` matching Mockup 04.
   - `StudioSegmented`: add a calm connected pill track (`rounded-lg bg-[var(--bg-subtle)] p-0.5 border border-[var(--border-hairline)]/60`) with crisp elevated sliding thumb (`bg-[var(--bg-elevated)] shadow-xs border border-[var(--border-hairline)]`) — exactly matching Mockups 03 (`Board | List | Member`, `Overview | Group Chat`) & 04 (`Light | Dark | System`, `Small | Default | Large`, `Compact | Comfortable | Spacious`)!
   - `StudioSwitch`: crisp `h-5 w-9` (`20px × 36px`) rounded-full track with smooth `16px` thumb and `shadow-xs` matching Mockup 04.
   - `StudioSelect`: increase height from `h-7` to `h-8` (`32px`) with `rounded-lg` for cleaner settings alignment.
8. **`CommandPalette.tsx`**:
   - Use `rounded-2xl` `.studio-popover`, `h-[var(--chrome-modal-header-h)]` search bar, crisp hairline dividers, `text-[var(--accent-ink)]` on highlighted shortcuts/active items.

---

### Track C — Chat & Welcome Canvas
**Owned files**: `ChatCanvas.tsx`, `ComposerControls.tsx`, `ComposerMenus.tsx`, `ParallaxStage.tsx`, `RichMarkdown.tsx`, `BotLiveTurnCard.tsx`.

1. **`ChatCanvas.tsx`**:
   - **Unified macOS clearance & Full-width collapsed shell**:
     - When `sidebarCollapsed` is true (`data-shell="full"`), render the `44px` `<header>` as `.tboat-hull-header` in seamless `bg-[var(--bg-rail)]` with `isMac ? 'pl-[var(--chrome-mac-after-rail)]' : 'pl-3.5'` (unifying both requirement-chat `pl-[42px]` and normal-chat `pl-[40px]`!) and wrap the conversation + composer body below in `.tboat-sheet`.
     - When sidebar is open (`data-shell="sidebar"`), the `44px` header sits cleanly inside `.tboat-main` (`bg-[var(--bg-canvas)] border-b border-[var(--border-hairline)]`, transparent over Welcome empty state until scrolled).
   - **Header Restraint**: Keep active chat header crisp and single-line (breadcrumb `Project / Thread Title` + quiet folder trigger on left; at most 2 quiet icon buttons on right). Consolidate stacked requirement chat header bars so requirement workspace doesn't push messages down behind hardcoded `pt-14` (use normal flex flow with compact single-row tab strip).
   - **Conversation Stream Polish (Mockup 01)**:
     - User message bubble: `rounded-2xl border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-4 py-2.5 text-body text-[var(--ink-primary)]` (clean, zero heavy shadow).
     - Assistant response: borderless editorial prose on `--bg-canvas`, compact `EngineIcon + Name · time · duration` header, refined collapsible `TurnProcessFold` / tool pill (`rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-card)] px-2.5 py-1 text-caption`), and clean `FileChangeStrip` diff cards (`bg-[var(--bg-card)] rounded-xl border border-[var(--border-hairline)]`).
   - **Welcome / Empty Launchpad (Mockup 02)**:
     - Centered calm focal typography (`font-display text-[clamp(1.625rem,2.6vw,2.125rem)] font-semibold tracking-[-0.03em] text-[var(--ink-primary)]`) + single muted subtitle line (`text-body-sm text-[var(--ink-muted)]`) — clean, high contrast, zero eyebrow kickers.
     - Centered sculpted frosted `.studio-composer` (`max-w-[680px]`, remove conflicting `rounded-[10px]` class so `.studio-composer`'s `18px` radius applies cleanly without `!important`).
     - Starter prompt pills: replace `.studio-popover` (`line 3561`) with the lighter `.studio-pill-action` (`rounded-[10px] border border-[var(--border-control)] bg-[var(--bg-elevated)]/85 backdrop-blur-md px-3.5 py-2 text-body-sm font-medium text-[var(--ink-primary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)]`, subtle `text-[var(--accent-ink)]` icon) matching Mockup 02!
   - **Composer Dock**: `rounded-[18px]`, `textarea` with comfortable `px-4 pt-3.5 pb-2`, bottom control bar `px-3 pb-2.5` with `ComposerControls` on left and `/`, `@`, attach + crisp `size-8` circular `bg-[var(--accent)] text-[var(--accent-fg)]` Send CTA on right.
2. **`ParallaxStage.tsx`**:
   - Remove hardcoded Harbor RGB strings on `coverTitle` (`line 445`); use `color: color-mix(in srgb, var(--ink-primary) 88%, transparent)` so all 9 skins harmonize.
   - Ensure dark harbor plate maintains `>70%` calm dark mineral negative space behind the focal headline & frosted composer (via subtle `--parallax-veil` pocket).
3. **`RichMarkdown.tsx`**:
   - Read live CSS variables via `getComputedStyle(document.documentElement)` for Mermaid `themeVariables` (`--bg-card`, `--border-control`, `--ink-primary`, `--ink-muted`, `--bg-subtle`, `--bg-canvas`) instead of hardcoded zinc hexes (`lines 68-85`).
   - Replace `bg-black/[0.048] dark:bg-white/[0.08]` on clickable file path chips (`lines 342, 368`) with `bg-[var(--bg-subtle)] hover:bg-[var(--bg-active)] hover:text-[var(--accent-ink)]`.
   - Polish fenced code blocks with crisp `bg-[var(--bg-card)] rounded-xl border border-[var(--border-hairline)]`, subtle language/filename header bar with Copy button, and soft emerald/rose line highlights for `diff` fences (matching Mockup 01).
4. **`ComposerControls.tsx`, `ComposerMenus.tsx`, `BotLiveTurnCard.tsx`**:
   - Ensure all popover menus use `.studio-popover rounded-xl p-1`, all active badges/icons use `text-[var(--accent-ink)]`, and approval/question cards in `BotLiveTurnCard` use clean `rounded-xl` hairline framing without nested card cages.

---

### Track D — Requirements & Group Chat
**Owned files**: `RequirementBoardView.tsx`, `RequirementFlowPrimitives.tsx`, `RequirementGroupChatPane.tsx`, `RequirementInspectorPanel.tsx`, `RequirementWorkflowCard.tsx`, `GroupChatView.tsx`, `PrivateMentionTriageTray.tsx`, `ContractChangeBanner.tsx`, `StagePipelineEditor.tsx`.

1. **`RequirementBoardView.tsx` — v6.1 Team Requirement Management Workspace (Matches Mockups `03-team-requirement-pipeline-light.png` & `05-team-requirement-workload-light.png`)**:
   - **Why v6.1 supersedes personal Kanban**: TBoat requirements (`packages/protocol/src/requirements.ts`) are Sprint-scoped, multi-role, ordered-stage delivery pipelines with per-stage assignees (`assignees[]`), stage handoffs (`contract_change`, `rework`, `task_dispatch`, `gitRefs`), flow summaries (`deriveRequirementFlowSummary`), and user-specific pending triage alerts (`deriveMyRequirementPerspective`). The workspace MUST surface Sprint delivery health, per-stage ownership, handoff/contract-change alerts, and team member capacity at a glance — never hide them inside narrow personal task cards.
   - **Shell & Chrome Preservation**: Keep TBoat's existing `48px` icon-only `ActivityRail` and `26px` `StatusBar` untouched. Outer wrapper uses `bg-[var(--bg-rail)]`; `<header className="tboat-hull-header titlebar-drag ...">` uses `bg-[var(--bg-rail)] border-b-0 h-[var(--chrome-header-h)]` with `isMac ? 'pl-[var(--chrome-mac-after-rail)]' : 'pl-4'` (zero macOS traffic-light border collision); body beneath wraps in `<div className="tboat-sheet flex min-h-0 flex-1 overflow-hidden">`.
   - **Top `44px` Hull Toolbar**:
     - Left: `font-display text-title-sm font-semibold` title + subtle `1px` divider + `Sprint` selector (`PropertyPillSelect` ghost variant showing Sprint name + date range when available) + quiet compact count summary (`hidden xl:inline`).
     - Center/Right: connected `StudioSegmented` (`Pipeline` [DEFAULT `'pipeline'`] | `Workload` [`'workload'`] | `Board` [`'board'`]), compact search input (`w-44 lg:w-52`, filtering by code, title, stage name, assignee name, and owner name), quiet `⋯` overflow popover (Closed/Archived toggle, Flow Templates, Refresh Sync), and ONE single `.studio-primary` `+ New Requirement` CTA.
   - **Sprint Delivery Overview Strip** (top of left workspace pane inside `.tboat-sheet`, `border-b border-[var(--border-hairline)] bg-[var(--bg-canvas)] px-5 py-3.5`):
     - Left: active Sprint name (`Sprint 14 · Q4 Auth & Team Collab` or All Sprints fallback) + semantic status badge (`Active` emerald / `Planned` subtle / `Completed` accent-soft) + date range (`startDate – endDate` when present) + quiet second-line `sprint.goal` (`text-caption text-[var(--ink-muted)] truncate`).
     - Right: proportional 4-segment health bar (`h-2 w-44 rounded-full bg-[var(--bg-subtle)] overflow-hidden flex` — Done `bg-emerald-500`, In Progress `bg-[var(--accent)]`, Blocked `bg-rose-500`, Ready subtle track) + tabular delivery ratio (`4 / 11 delivered · 36%`). Uses `flex-wrap items-center justify-between gap-3` so it stays clean when the `420px` inspector is open.
   - **Team Triage & Filter Bar** (`border-b border-[var(--border-hairline)] bg-[var(--bg-recessed)]/55 px-5 py-2 flex flex-wrap items-center justify-between gap-2`):
     - Left **Scope Pills** (with tabular counts derived from sprint requirements before scope filter):
       * `All` (total count)
       * `Mine` (`isAssignedToMe` or `ownerUserId === currentUserId`)
       * `Needs Action` (small amber dot; `hasPendingChange` or `hasUpstreamHandoff` or pending `contract_change`/`rework` handoff)
       * `Blocked` (small rose dot; derived status `'blocked'` or any stage `'blocked'`)
     - Right **Filter & Sort Controls** (`PropertyPillSelect`, compact `size="sm"`): `Priority` (`All` / `P0`–`P3`), `Member` (`All Members` / members / `Unassigned`), and `Sort` (`Attention First` default [Blocked / Contract Change / Urgent first] | `Priority` | `Updated` | `Code`).
   - **View 1 (DEFAULT) — Team Delivery Pipeline Matrix (`viewMode === 'pipeline'`, Mockup `03-team-requirement-pipeline-light.png`)**:
     - Sticky column header (`bg-[var(--bg-card)]/75 border-b border-[var(--border-hairline)] px-5 py-1.5 text-micro font-medium text-[var(--ink-muted)]`) grouped by collapsible derived status sections (`Blocked`, `In Progress`, `Ready`, `Done` [collapsed when open items exist], `Canceled` when Closed toggled):
       * **Full Width (`!selectedRequirement`)**: 5-column aligned grid (`grid-cols-[minmax(220px,1.25fr)_minmax(340px,2fr)_minmax(150px,0.9fr)_104px_64px] gap-3`): `Requirement` | `Stage Pipeline & Owners` | `Flow & Handoffs` | `Owner` | `Collab`.
       * **With `420px` Inspector Open**: automatically collapses `Flow & Handoffs` and `Owner` columns (`grid-cols-[minmax(200px,1fr)_minmax(280px,1.55fr)] gap-3`, restoring `Owner` at `2xl`) and surfaces compact owner + handoff metadata inline beneath the title so there is **ZERO horizontal overflow** at 1280–1440px!
     - **Row Anatomy**: Selected row gets `bg-[var(--bg-active)]/55` + crisp `3px` left `--accent` edge bar.
       * `Requirement`: Compact priority pill (`P0` rose, `P1` amber, `P2` subtle, `P3` muted, `font-mono text-micro`) + monospace `REQ-XX` + `text-body-sm font-medium` title + inline triage alert pill (`Contract Change` amber, `Upstream Ready` accent-soft/ink, or `Blocked` rose) when real protocol signals exist.
       * `Stage Pipeline & Owners`: Ordered horizontal connected stage pills (`flex-wrap items-center gap-x-1.5 gap-y-1.5` separated by `ArrowRight`). Each clickable pill shows `StageGlyph` + **Stage Name** + `·` + **Assignee short name** (or muted amber `Unassigned`) + `Paperclip` icon if stage has handoffs; clicking opens that stage in Workbench (`e.stopPropagation()`). Semantic pill tones: Done emerald, Active `--bg-active`/`--accent-ink`, Blocked rose, Pending `--bg-subtle`.
       * `Flow & Handoffs`: `formatRequirementFlowText(...)` + handoff count (`2 handoffs`) or `blockedReason`.
       * `Owner`: circular `size-5` initials avatar + owner display name.
       * `Collab`: quiet `MessageSquare` (opens Inspector directly to `Group Chat` tab) + `ArrowRight` (enters Workbench).
   - **View 2 — Team Workload & Member Capacity Matrix (`viewMode === 'workload'`, Mockup `05-team-requirement-workload-light.png`)**:
     - **Clickable Member Capacity Cards Strip** (`px-5 py-3.5 border-b border-[var(--border-hairline)] bg-[var(--bg-recessed)]/40`, responsive `grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-2.5`):
       * One card per team member with assigned stages: `rounded-xl border p-3 bg-[var(--bg-elevated)]` (selected card gets `border-[var(--accent)] bg-[var(--bg-active)]/40 shadow-[0_0_0_2px_var(--accent-soft)]`), displaying circular `size-7` initials avatar + name + inferred primary stage role chip (`Frontend`, `Backend`, `QA`), tabular breakdown (`N Active · M Blocked · K Queued` with soft rose pill when `M > 0`), and proportional segmented load bar (`--accent` active / rose blocked / `--border-strong` queued).
       * Dedicated amber **Unassigned Warning Card** (`border-amber-500/30 bg-amber-500/[0.06]`) whenever open stages lack an assignee (`N open stages need owner`), clickable to filter unassigned lanes.
     - **Per-Member Delivery Lanes**: Collapsible member lanes (`▾ Sarah · 1 active · 1 blocked · 1 queued`) rendering the aligned Delivery Pipeline rows with **that lane member's assigned stages boldly highlighted** (solid `bg-[var(--accent)] text-[var(--accent-fg)]` when active, strong rose tint when blocked, soft amber outline when queued) plus quick `Owner` and `Workbench →` actions.
   - **View 3 — Upgraded Team Standup Board (`viewMode === 'board'`, optional 3rd tab)**:
     - Clean standup columns (`Blocked / Review`, `In Progress`, `Ready`, plus `Done` when present/Closed active) using `rounded-xl bg-[var(--bg-card)] p-2.5` troughs, upgraded from personal cards to **Team Responsibility Cards**:
       * Top row: Priority pill (`P0`–`P3`) + monospace `REQ-XX` + Owner avatar/name + quick `Group Chat` button.
       * Title (`line-clamp-2 text-body-sm font-medium`) + inline triage alert pill (`Contract Change` / `Upstream Ready` / `Blocked reason`) when present.
       * **Stage-by-Stage Responsibility Rows** (up to 4 visible + `+N more`): compact rows showing `StageGlyph` + Stage Name + right-aligned Assignee name (or `Unassigned`) + handoff clip icon.
       * Footer: flow summary snippet + `Workbench →` action.
   - **Docked Right Team Collaboration Inspector (`w-[420px]`, `border-l border-[var(--border-hairline)] bg-[var(--bg-recessed)]`)**:
     - Header (`h-[var(--chrome-header-h)] px-4 border-b border-[var(--border-hairline)]`): monospace `REQ-XX` + Priority pill + connected `StudioSegmented` (`Details` | `Group Chat` with message count when loaded) + `×` close button.
     - Progress & Action Strip (`px-4 py-2.5 border-b border-[var(--border-hairline)] bg-[var(--bg-canvas)]/60`): proportional stage progress bar + `X / Y stages done` (`text-micro tabular-nums`) on left + crisp `Open Workbench →` action (`text-[var(--accent-ink)]`) on right.
     - `Details` Tab: editable title + compact property pills (`Sprint`, `Priority`, `Owner`), framed `Ordered Stage Pipeline` card (`rounded-xl border bg-[var(--bg-elevated)] p-3.5 shadow-xs`) wrapping `StagePipelineEditor` with quick status controls (`Unblock`/`Start`/`Complete`) and inline nested **Handoff Deliverable** previews (`DispatchKindBadge`, version, time, summary, `GitBranch` ref chips), framed `PRD & Links` card below, and quiet archive/delete footer.
     - `Group Chat` Tab: live requirement group thread with `@mention` highlighting (`text-[var(--accent-ink)]`), elevated `TBoat Bot` structured cards + `Open in Workbench` button, and bottom reply composer.
   - **Localization & Token Discipline**: Keep `apps/desktop/src/renderer/i18n/locales/enterprise.ts` **untouched** to preserve 12-language `i18n.test.ts` key parity; localize all new v6.1 labels inside `getBoardUiCopy(locale)` (`zh-CN`, `zh-TW`, `ja`, `ko`, `en`) in `RequirementBoardView.tsx`. Strictly zero raw `text-[10px..18px]`, zero `bg-[var(--brand)]`, zero `text-[var(--accent)]` (use `text-[var(--accent-ink)]`), and zero `py-0.2`.
2. **`RequirementFlowPrimitives.tsx`**:
   - Replace all 13× raw `text-[10px]`/`text-[11px]` with `text-micro`.
   - Consolidate raw Tailwind badge color strings into a clean shared semantic tone helper respecting dark/light contrast and keeping stage progress chips subtle (`bg-[var(--bg-subtle)]`, emerald only for done, accent-soft/ink for active, amber/rose only for blocked).
3. **`GroupChatView.tsx`**:
   - Adopt the exact same unified full-width hull header (`.tboat-hull-header`, `pl-[var(--chrome-mac-after-rail)]`) + `.tboat-sheet` floating inset body so the left session list sits cleanly INSIDE the rounded `.tboat-sheet` (`bg-[var(--bg-recessed)] border-r border-[var(--border-hairline)]`) — eliminating the macOS green traffic-light vertical border collision!
   - Fix all 9× `text-[var(--accent)]` → `text-[var(--accent-ink)]` and replace non-standard `py-0.2` (`line 778`) with `py-0.5`.
4. **`RequirementGroupChatPane.tsx`, `RequirementInspectorPanel.tsx`, `RequirementWorkflowCard.tsx`, `PrivateMentionTriageTray.tsx`, `ContractChangeBanner.tsx`, `StagePipelineEditor.tsx`**:
   - Unify message cards to clean `rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-elevated)]` (matching Mockup 03's `TBoat Bot` card with single `.studio-primary` action button), fix any `text-[var(--accent)]` → `text-[var(--accent-ink)]`, and eliminate nested bordered boxes.

---

### Track E — Secondary Views, Settings & Modals
**Owned files**: `SkillsView.tsx`, `MemoryView.tsx`, `SettingsModal.tsx`, `settings/GeneralAppearanceTabs.tsx`, `settings/AccountSwitcherSection.tsx`, `settings/AgentChatTabs.tsx`, `settings/ProvidersTab.tsx`, `settings/TerminalSystemTabs.tsx`, `EnterpriseModal.tsx`, `ProjectModal.tsx`, `PromoteToRequirementModal.tsx`, `RequirementTemplateModal.tsx`, `NewSessionModal.tsx`, `HandoffModal.tsx`, `StageDispatchModal.tsx`, `SpaceMigrationModal.tsx`, `WorkflowBroadcastConfirmModal.tsx`.

1. **`SettingsModal.tsx` (Matches Mockup 04)**:
   - Unify left Settings Nav width from `w-[236px]` to `w-[var(--chrome-sidebar-w)]` (`248px`, matching Chat Sidebar identically so toggling Settings causes zero horizontal jump and eliminates `Providers & ...` truncation!).
   - Replace verbose `2 connected` badge on the `Providers` nav row with a compact tabular numeric pill (`2`, matching Mockup 04) so nav labels never truncate.
   - Use `isMac ? 'pl-[var(--chrome-mac-after-rail)]' : 'pl-3.5'` on the top brand bar.
   - Refine `← Back to Workspace` button (`h-8 rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-elevated)]/70 hover:bg-[var(--bg-elevated)] text-body-sm`), `Search settings... ⌘F` control (`h-8 rounded-lg`), and nav items (`h-8 rounded-lg`, active item `studio-nav-active text-[var(--accent-ink)]` with icon in `text-[var(--accent-ink)]` instead of overriding back to `--ink-primary`).
   - Content column: `max-w-[660px] px-8 pt-6 pb-16` inside `.tboat-settings-main` (`bg-[var(--bg-canvas)]`).
2. **`settings/GeneralAppearanceTabs.tsx` (Matches Mockup 04)**:
   - Update `SKIN_OPTIONS` light/dark preview hexes to match the upgraded v6 `gen-skins.py` palettes.
   - Polish the 3×3 Skin Swatch tiles: `rounded-xl p-2`, crisp dual-tone mini-window strip (`h-10 rounded-lg`) with accent header bar + surface preview, selected state `border-[var(--accent)] ring-2 ring-[var(--accent-ring)]` with crisp circular teal checkmark badge.
   - Ensure `Code Font` section renders a clean single-line monospace preview container (`rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-3 py-2 font-mono text-caption`) matching Mockup 04.
3. **`settings/AccountSwitcherSection.tsx` & Other `settings/*` Tabs**:
   - **Critical WCAG Fix**: Replace ALL 5× `bg-[var(--brand)] text-white` (`lines 340, 672, 704, 827, 1120`) with `bg-[var(--accent)] text-[var(--accent-fg)]`.
   - Replace all 8× `text-[var(--accent)]` / `text-[var(--brand)]` with `text-[var(--accent-ink)]`.
   - Replace all 14× raw `text-[10px]` with `text-micro`.
4. **`SkillsView.tsx` & `MemoryView.tsx`**:
   - Adopt the unified full-width hull header (`.tboat-hull-header`, `bg-[var(--bg-rail)] border-b-0`, `pl-[var(--chrome-mac-after-rail)]`) + `.tboat-sheet` floating inset body (identical to `RequirementBoardView` & `GroupChatView`).
   - Replace all `text-[var(--accent)]` → `text-[var(--accent-ink)]`, replace `bg-white/20` (`MemoryView.tsx:636`) with `bg-[var(--accent-fg)]/18`, and replace non-standard `py-0.2` (`SkillsView.tsx:587`, `MemoryView.tsx:903-925, 1093`) with `py-0.5`.
   - Ensure empty/unauthenticated states use calm editorial typography + single `.studio-primary` CTA (no decorative badges or button walls).
5. **All Modals (`EnterpriseModal`, `ProjectModal`, `PromoteToRequirementModal`, `RequirementTemplateModal`, `NewSessionModal`, `HandoffModal`, `StageDispatchModal`, `SpaceMigrationModal`, `WorkflowBroadcastConfirmModal`)**:
   - **Unified Modal Chrome Standard**:
     - Outer dialog panel: `.studio-popover rounded-2xl overflow-hidden` (remove opaque `bg-[var(--bg-elevated)]` overrides that strip `.studio-popover` in `PromoteToRequirementModal` and `RequirementTemplateModal`).
     - Modal header: unified `flex h-[var(--chrome-modal-header-h)] shrink-0 items-center justify-between border-b border-[var(--border-hairline)] px-5` with `text-title-sm font-semibold text-[var(--ink-primary)]` and quiet `size-7 rounded-lg` close `×` button.
     - Modal footer: `flex items-center justify-end gap-2 border-t border-[var(--border-hairline)] bg-[var(--bg-recessed)]/60 px-5 py-3` with quiet ghost Cancel + single `.studio-primary h-8 rounded-lg px-3.5 text-body-sm font-medium` primary CTA.
     - Replace raw `text-[17px]` / `text-[10px]` in `PromoteToRequirementModal` (`lines 182, 220, 242`) with `text-title` / `text-micro`, and fix all `text-[var(--accent)]` → `text-[var(--accent-ink)]` in `EnterpriseModal`.

---

## 6. Verification & QA Acceptance Criteria

Before marking the redesign complete in Phase 3:
1. **Build & Tests**: `python3 packages/design-system/scripts/gen-skins.py` exits `0` (all 9 skins × Light/Dark WCAG AA verified); `npm run typecheck` and `npm run test:desktop` pass with zero regressions.
2. **Token Hygiene Check**: Zero remaining `text-[10px]`, `text-[11px]`, `text-[16px]`, `text-[17px]`, `py-0.2`, `bg-[var(--brand)] text-white`, hardcoded `pl-[36px]`/`pl-[40px]`/`pl-[42px]`, or `text-[var(--accent)]` (except intentionally on solid backgrounds) in `apps/desktop/src/renderer/components/`.
3. **Visual Fidelity Verification (Live Browser / Electron Screenshots)**:
   - Compare rendered screenshots side-by-side against `docs/redesign-mockups/01–05.png`:
     - Light Chat Workspace + Inspector matches Mockup 01 (`#ECEFF3` hull, `#FFFFFF` `14px` floating sheet, clean header, crisp code/diff card, frosted Composer, recessed `#F7F9FB` inspector + `40px` right rail, `26px` status bar).
     - Dark Welcome Launchpad matches Mockup 02 (`#090E14` hull, `#0F161F` floating sheet, calm dark harbor horizon, centered focal typography, frosted dark Composer, quiet starter pills).
     - Light Team Requirement Delivery Pipeline matches Mockup `03-team-requirement-pipeline-light.png` (seamless `44px` hull toolbar, `Pipeline | Workload | Board` switcher defaulting to `Pipeline`, Sprint Delivery Overview Strip, Team Triage & Filter Bar, aligned stage-owner pipeline rows with zero overflow when `420px` `Details | Group Chat` Inspector is open).
     - Light Team Workload & Capacity Matrix matches Mockup `05-team-requirement-workload-light.png` (clickable Member Capacity Cards + amber Unassigned warning card + per-member delivery lanes highlighting that member's assigned stages).
     - Light Settings (Appearance) matches Mockup 04 (`248px` settings nav aligned identically with Chat sidebar, `14px` floating canvas, 3×3 skin swatches, connected segmented controls, crisp switches).
   - Verify macOS traffic-light zone (`x = 0..84px, y = 0..44px`) has **zero** vertical borders slicing through it in every view (`Chat`, collapsed `Chat`, `Board`, `Skills`, `Memories`, `Group Chat`, `Settings`).
