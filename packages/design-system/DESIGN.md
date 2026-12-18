# TBoat 设计规范 v6 · Harbor Atelier（海港建筑画室 + 统一浮岛工作区）

> 适用范围：`apps/desktop`（Electron 桌面端）
> 源码位置：`packages/design-system/`（npm 包名 `@tboat/design-system`）
> 一句话概括：**默认 `shuimo` 水墨风格（宣纸单页平铺 + 墨色单一信号 + 朱砂印章品牌 + 衬线标题 + 水墨山水视差空态）；另有 9 套经 WCAG AA 数学校验的皮肤沿用 Harbor Atelier 浮岛几何（矿石外框 + 纯白浮岛 + Space Grotesk / Inter）。**
>
> 水墨风格的专属说明见 [3.0.1 水墨 Shuimo](#301-水墨-shuimo默认风格)。

---

## 目录

1. [快速上手](#1-快速上手)
2. [设计原则](#2-设计原则)
3. [色彩](#3-色彩)
4. [字体与排版](#4-字体与排版)
5. [间距与密度](#5-间距与密度)
6. [圆角](#6-圆角)
7. [阴影与层级](#7-阴影与层级)
8. [窗口布局](#8-窗口布局)
9. [组件规范](#9-组件规范)
10. [动效](#10-动效)
11. [图标与品牌素材](#11-图标与品牌素材)
12. [可访问性](#12-可访问性)
13. [该做 / 不该做](#13-该做--不该做)
14. [文件地图与修改指南](#14-文件地图与修改指南)

---

## 1. 快速上手

### 1.1 引入

两个 App 的入口 CSS 都只需要两行：

```css
@import "tailwindcss";
@import "@tboat/design-system";   /* 自带 Inter 字体、Token、表面、动效、Markdown 排版 */
```

### 1.2 黄金法则

| # | 规则 |
| :-- | :-- |
| 1 | **颜色只用 CSS 变量**：`bg-[var(--bg-card)]`、`text-[var(--ink-muted)]`。禁止写死 `#xxxxxx`、`bg-white`、`text-gray-500`。 |
| 2 | **字号只用语义类**：`text-body-sm`、`text-caption`……禁止 `text-[13px]`、`text-sm`。 |
| 3 | **彩色只有两种用途**：品牌/交互用 `--accent`（随皮肤，默认海港深蓝 `harbor`）；状态用 emerald / amber / rose。 |
| 4 | **优先用现成工具类**：`.studio-card`、`.studio-control`、`.studio-primary`…… 不要自己拼阴影和边框。 |
| 5 | **改配色只改皮肤脚本**：组件代码里不应出现任何主题 / 皮肤判断。 |

### 1.3 最常用的写法

```tsx
// 主按钮
<button className="studio-press studio-primary h-9 rounded-lg px-4 text-body-sm font-medium">保存</button>

// 次按钮（幽灵）
<button className="h-8 rounded-md px-3 text-body-sm text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]">取消</button>

// 卡片
<div className="studio-card rounded-xl p-[var(--card-pad)]">…</div>

// 选中的导航项
<button className={selected ? 'studio-nav-active rounded-md' : 'rounded-md text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]'}>…</button>
```

---

## 2. 设计原则

| 原则 | 含义 | 落地方式 |
| :-- | :-- | :-- |
| **① 矿石分层** | 用明确的图底深浅建立空间，而不是粗边框和重阴影 | 外框 Hull（`#ECEFF3` / `#090E14`）→ 浮岛画布（`#FFFFFF` / `#0F161F`）→ 次级面板与微tint卡片；分隔线一律 `1px` hairline |
| **② 单一信号色** | 全界面只有一种"可点/已选/聚焦"的颜色 | `--accent`（随皮肤，默认 `harbor`）：主按钮、选中指示、开关、焦点环；强调文字一律用 `--accent-ink` |
| **③ 氛围只给空态** | 品牌感集中在"还没开始"的时刻，工作时保持安静 | 欢迎页、未登录页使用克制视差画布与光晕；对话流、看板、设置内不出现装饰 |
| **④ 建筑秩序** | 统一浮岛圆角与通透毛玻璃浮层，无跳壳、无红绿灯撞线 | 浮岛 `14px`、Composer `18px`、卡片 `12px`、控件 `8px`；仅浮层使用毛玻璃 |
| **⑤ 克制动效** | 显式过渡属性（禁用 `transition: all`），全局尊重减少动态效果 | 颜色 `140ms`、阴影/展开 `190ms`、面板 `230ms`；弹出类使用 `--ease-out-expo` / `--ease-spring` |

---

## 3. 色彩

### 3.0 皮肤系统（Skins）

所有颜色由**皮肤**决定。皮肤 = 一套底色家族 + 一个强调色，**每套都同时提供 Light / Dark 两份完整 Token**。

| 皮肤 `data-skin` | 名称 | 底色家族 | 强调色 Light / Dark | 气质 |
| :-- | :-- | :-- | :-- | :-- |
| `shuimo`（**默认**） | 水墨 | 宣纸 / 夜墨 | `#2A2722` / `#E4DDCD`（墨色，朱砂仅作品牌印章） | 简约、留白、东方书卷气 |
| `harbor` | 海港深蓝 | 矿石石灰岩 / 深海墨岩 | `#0B6380` / `#38B2D4` | 建筑感、沉静航海气质 |
| `iris` | 鸢尾蓝紫 | 冷白 | `#524CD8` / `#7570FF` | 现代、科技感 |
| `coral` | 珊瑚橙 | 纯白中性灰 | `#C74220` / `#FF784F` | 明亮、有温度 |
| `rose` | 雾玫瑰 | 雾白 | `#C4355B` / `#EB6086` | 柔和、辨识度高 |
| `terracotta` | 赭石陶土 | 暖陶白 | `#B8522D` / `#E07C58` | 温暖、人文 |
| `pine` | 松石绿 | 植物纸白 | `#116B5B` / `#3EB99B` | 沉静、自然 |
| `ink` | 墨水蓝 | GitHub 冷灰 | `#1B589C` / `#5597E2` | 专业、稳重 |
| `amber` | 琥珀金 | 纯白中性灰 | `#99640A` / `#EBB03F`（深色字） | 高级、工具感 |
| `graphite` | 石墨黑白 | 纯白中性灰 | `#1F2329` / `#E4E7EC` | 极简、克制 |

**工作方式**

- `<html data-skin="coral" class="dark">`：`data-skin` 选皮肤，`.dark` 选明暗，两者正交组合（9 × 2 = 18 种外观）。
- 默认皮肤 `harbor` 的 Token 直接写在 `tokens.css` 的 `:root` / `.dark`；其余 8 套皮肤在 `skins.css` 中以 `:root[data-skin='x']` 与 `:root[data-skin='x'].dark` 覆盖。
- **两份 CSS 都由脚本生成**：修改 `scripts/gen-skins.py` 中的 `NEUTRALS`（底色家族）或 `SKINS`（强调色）后运行 `python3 packages/design-system/scripts/gen-skins.py`。脚本内置 144 项 WCAG AA 自动化对比度断言（`ink1/canvas >= 7.0`、`ink1/card >= 7.0`、`ink2/canvas >= 4.5`、`ink3/canvas >= 4.5`、`ink3/rail >= 4.5`、`ink3/active >= 4.5`、`ink/canvas >= 4.5`、`ink/active >= 4.5`、`fg/accent >= 4.5`），同时按皮肤画布色动态生成 `--parallax-veil` / `--parallax-veil-mid` 与 `--scrollbar-thumb` / `--scrollbar-thumb-hover`。
- 桌面端：「设置 → 外观 → 皮肤」切换，持久化到 `AppSettings.skin`（`'harbor' | 'iris' | 'coral' | 'rose' | 'terracotta' | 'pine' | 'ink' | 'amber' | 'graphite'`），并缓存到 `localStorage['tboat:skin']`，在 `main.tsx` 首帧前应用以避免闪色。
- 未设置 `data-skin` 时默认启用 `harbor`。

> [!IMPORTANT]
> 组件只能使用语义 Token（`--accent`、`--accent-ink`、`--bg-card`……），**禁止**在组件里写任何皮肤专属色值，否则切换皮肤会失效。

### 3.0.1 水墨 Shuimo（默认风格）

颜色 Token 与其它皮肤一样由 `gen-skins.py` 生成（底色家族 `xuan`，通过全部 WCAG 断言）；**结构层**写在 `src/shuimo.css`，全部以 `:root[data-skin='shuimo']` 限定，切换到其它皮肤时 Harbor 浮岛几何原样恢复。

| 原则 | 落地 |
| :-- | :-- |
| **一纸** 单页平铺 | 取消浮岛：`.tboat-main` / `.tboat-settings-main` 贴边，仅左侧 1px hairline；全宽视图 `.tboat-sheet` 仅留左上 10px 圆角；外框带极淡宣纸纤维纹理（仅亮色）；无毛玻璃（`--glass-blur: none`）；阴影几乎归零，层级靠 hairline |
| **一墨** 单一信号 | `--accent` 为墨色（亮 `#2A2722` / 暗 `#E4DDCD`），主按钮即一笔浓墨；选中态 = 淡墨晕染 `--ink-wash-strong`，无描边；焦点 = 墨线 + 3px 淡墨环 |
| **一印** 朱砂印章 | 新增 `--seal` / `--seal-fg`；`--brand` / `--brand-gradient` 改为朱砂，只出现在 `.studio-brand-tile`（品牌徽章，4px 方印） |
| **留白** | 标题字体 `--font-display` 切换为衬线（Iowan Old Style / Palatino + 宋体 Songti SC）；`.studio-gradient-text` 改为纯墨色；圆角整体收紧（控件 6px、卡片 8px、Composer 12px） |

**水墨视差空态**（`ParallaxStage.tsx`）：在 `shuimo` 下自动换用 `assets/parallax/ink-*.webp` 四张灰度水墨图（白底）：

| 图层 | 欢迎页（launchpad） | 看板 / Skill / 记忆（ambient deck） |
| :-- | :-- | :-- |
| scene | `ink-scene` 远山云雾 | `ink-scene` |
| mid | `ink-mid` 孤舟蓑笠翁 | `ink-deck` 竹石 |
| near | `ink-near` 松枝 | 隐藏（保持简约） |

图层带 `.tboat-ink-plate`：亮色 `mix-blend-mode: multiply`（白底消失，墨色印在宣纸上）；暗色 `invert(1) brightness(…)` + `screen`（月下淡墨）。舞台容器以 `--bg-canvas` 打底，保证混合在 transform 堆叠上下文内生效。

> 老用户迁移：`settings.json` 新增 `appearanceRevision: 2`。首次启动时仍为旧默认 `harbor`（或未设置）的配置会一次性切换为 `shuimo`；手动选过其它皮肤的保持不变。

### 3.1 Token 语义（以 harbor v6 为例）

| Token | Light | Dark | 用在哪里 |
| :-- | :-- | :-- | :-- |
| `--bg-rail` / `--bg-sidebar` | `#ECEFF3` | `#090E14` | 外框 Hull：ActivityRail、侧栏、设置导航、全宽顶栏、状态栏 |
| `--bg-canvas` | `#FFFFFF` | `#0F161F` | **浮岛工作区画布**（`.tboat-main` / `.tboat-settings-main` / `.tboat-sheet`） |
| `--bg-recessed` | `#F7F9FB` | `#0C1219` | 右侧 Inspector、需求详情抽屉、右侧活动栏、次级面板 |
| `--bg-card` | `#F8FAFC` | `#141D28` | `StudioGroupCard`、看板列槽、Diff / 代码块、结构化卡片 |
| `--bg-subtle` | `#F1F5F8` | `#1B2634` | 用户气泡、分段控件轨道、行内代码底、安静计数胶囊 |
| `--bg-elevated` | `#FFFFFF` | `#182330` | 悬浮 Composer、Popover、下拉菜单、分段滑块、看板卡片、输入框 |
| `--bg-hover` | `rgba(15, 26, 36, 0.048)` | `rgba(214, 232, 248, 0.055)` | 行项 / 幽灵按钮悬停 |
| `--bg-active` | `#E4F2F6` | `rgba(56, 178, 212, 0.14)` | 选中导航底色、Rail 激活块、选中看板卡微 tint |
| `--border-hairline` | `#E3E8EE` | `rgba(214, 232, 248, 0.08)` | 分割线、浮岛描边、卡片边框（最常用） |
| `--border-control` | `#D4DCE4` | `rgba(214, 232, 248, 0.13)` | 输入框、Select、Composer、Popover |
| `--border-active` | `#B9DCE7` | `rgba(56, 178, 212, 0.34)` | 选中导航描边、选中卡片描边 |
| `--border-strong` | `#B3C1CE` | `rgba(214, 232, 248, 0.22)` | 悬停加深与轻强调边框 |
| `--ink-primary` | `#0F1A24` | `#EDF3F8` | 标题、正文、主标签 |
| `--ink-secondary` | `#435567` | `#A4B8CA` | 次要正文、非激活导航标签 |
| `--ink-muted` | `#586B7E` | `#7C93A8` | 描述、占位、时间戳、状态栏 |
| `--scrollbar-thumb` / `hover` | `rgba(15, 26, 36, 0.18 / 0.34)` | `rgba(214, 232, 248, 0.18 / 0.34)` | 随皮肤生成的悬停细滚动条 |

> 只有三级文字色。需要"更淡"时用 `text-[var(--ink-muted)]/60`。

### 3.2 强调色 Token

| Token | 含义 |
| :-- | :-- |
| `--accent` | 主按钮底色、开关开启、选中指示条、焦点边框（`#0B6380` / `#38B2D4`） |
| `--accent-hover` | 主按钮悬停（`#085069` / `#4FC2E2`） |
| `--accent-fg` | 主按钮上的文字（`#FFFFFF` / `#06131B`，自动保证 ≥ 4.5:1） |
| `--accent-ink` | **所有强调色文字与图标**：选中导航文字、链接、行内代码、强调图标（`#09526B` / `#7AD7F0`） |
| `--accent-soft` | 浅强调底（Light 9% / Dark 14%） |
| `--accent-ring` | 焦点环、选区、引用线（Light 22% / Dark 32%） |
| `--switch-on` / `--switch-off` | 开关轨道 |

> ⚠️ 强调色**文字/图标**一律用 `--accent-ink`，强调色**底色**用 `--accent`，底色上的文字用 `--accent-fg`。

### 3.3 品牌 Token

| Token | 含义 |
| :-- | :-- |
| `--brand-gradient` | 品牌徽章 135° 三段渐变（随皮肤变化） |
| `--brand-fg` | 品牌渐变徽章上的前景文字/图标色（`#FFFFFF`） |
| `--brand-glow` / `--brand-glow-2` | 空态主 / 副光晕 |
| `--parallax-veil` / `--parallax-veil-mid` | 按每套皮肤画布 RGB 自动计算的 2.5D 视差柔光遮罩 |

### 3.4 毛玻璃（Glass）

| Token | Light | Dark | 用途 |
| :-- | :-- | :-- | :-- |
| `--glass-bg` | `rgba(255, 255, 255, 0.84)` | `rgba(24, 35, 48, 0.82)` | Composer 浮岛背景 |
| `--glass-border` | `rgba(255, 255, 255, 0.88)` | `rgba(214, 232, 248, 0.12)` | 浮层顶部 1px 内高光 |
| `--glass-blur` | `blur(20px) saturate(1.4)` | `blur(20px) saturate(1.35)` | `backdrop-filter` |

> Popover / 菜单为保证可读性使用 88% 不透明的 `--bg-elevated` + 同样的模糊。毛玻璃只用于"浮"在内容上的元素，不要给侧栏、卡片加。

### 3.5 语义状态色（直接用 Tailwind 色板）

| 语义 | 圆点 / 图标 | 浅底标签 | 场景 |
| :-- | :-- | :-- | :-- |
| 成功 / 在线 | `emerald-500` | `bg-emerald-50 text-emerald-700`（暗：`bg-emerald-500/15 text-emerald-400`） | 节点在线、已同步、通过 |
| 进行中 / 待审 | `amber-500` | `bg-amber-50 text-amber-700`（暗：`bg-amber-500/15 text-amber-400`） | 运行中、草稿待审批 |
| 危险 / 错误 | `rose-500` | `bg-rose-50 text-rose-700`（暗：`bg-rose-500/15 text-rose-400`） | 删除、失败、不可用 |

> 状态色**只表达状态**，不能拿来做装饰、分类或品牌。

---

## 4. 字体与排版

### 4.1 字体族

| 用途 | 字体栈 |
| :-- | :-- |
| 展示标题 | `Space Grotesk Variable`（包内自带 `.font-display`）→ `Inter Variable` → PingFang SC → system-ui |
| 界面 | `Inter Variable`（包内自带）→ `Inter` → SF Pro → PingFang SC → 微软雅黑 → system-ui |
| 代码 | 用户可选：系统 / SF Mono / JetBrains Mono / Menlo / Fira Code（`:root[data-code-font]`） |

已开启 Inter 字形特性 `cv02 cv03 cv04 cv11 ss03`（更圆润的 a、更易辨认的 1/l/I）。数字列、计时、行号请加 `tabular-nums`。

### 4.2 字号阶梯（9 级，只用这些）

| 类名 | 字号 | 行高 | 用在哪里 |
| :-- | :-- | :-- | :-- |
| `text-micro` | 11px | 1.35 | 状态栏、徽章、分组小标题、快捷键、时间戳 |
| `text-caption` | 12px | 1.45 | 描述文字、元数据、表格、次级按钮 |
| `text-body-sm` | **13px** | 1.45 | **桌面端主力**：导航、设置行、输入框、下拉项、按钮 |
| `text-body` | 14px | 1.62 | 对话正文、Markdown、Composer 输入 |
| `text-title-sm` | 15px | 1.4 | 弹窗 / 抽屉 / 面板标题 |
| `text-title` | 17px | 1.35 | 页面标题、空态标题 |
| `text-kpi` | 20px | 1.25 | 指标数字、登录卡标题 |
| `text-display` | 22px | 1.25 | 次级大标题 |
| `text-display-lg` | 28px | 1.2 | 品牌大标题 |

> 所有字号为 `rem`，跟随「设置 → 外观 → 字号」（`:root[data-font-size='sm'|'md'|'lg']` = 14.5 / 16 / 17.5px 基准）整体缩放。

### 4.3 字重

| 字重 | 用途 |
| :-- | :-- |
| 400 `font-normal` | 正文、设置行标题、导航项 |
| 500 `font-medium` | 按钮、选中项、表单标签、卡片标题 |
| 600 `font-semibold` | 页面标题、空态标题、品牌字样 |
| 700 | **不使用** |

### 4.4 特殊标题

欢迎页 / 登录页的主标题使用：

```tsx
<h1 className="studio-gradient-text text-[1.875rem] leading-tight font-semibold tracking-[-0.03em]">…</h1>
```

`studio-gradient-text` 是从主文字色到微带强调色的墨色的纵向渐变，**每屏最多一处**。

---

## 5. 间距与密度

### 5.1 基础间距

使用 Tailwind 4px 网格（`gap-1` = 4px，`p-3` = 12px …）。常用组合：

| 场景 | 值 |
| :-- | :-- |
| 图标与文字 | `gap-1.5`（6px）~ `gap-2`（8px） |
| 按钮内边距 | `px-3`（小）/ `px-4`（主按钮） |
| 卡片内边距 | `var(--card-pad)` |
| 区块之间 | `var(--section-gap)` |
| 列表项之间 | `var(--list-gap)` |

### 5.2 密度 Token（随「设置 → 外观 → 密度」切换，`:root` 默认值与 `comfortable` 完全一致）

| Token | 紧凑 | **舒适（默认）** | 宽松 |
| :-- | :-- | :-- | :-- |
| `--sidebar-item-py` | 4px | 6px | 7px |
| `--msg-stack-gap` | 16px | 24px | 28px |
| `--chat-pad-y` | 16px | 24px | 28px |
| `--panel-pad-x` | 16px | 24px | 28px |
| `--panel-pad-y` | 12px | 18px | 20px |
| `--card-pad` | 12px | 16px | 18px |
| `--section-gap` | 14px | 22px | 24px |
| `--list-gap` | 4px | 6px | 8px |

> 凡是"会随用户偏好变化"的间距，都应使用上表变量而非写死数值。

---

## 6. 圆角

| 类名 / Token | 值 | 用在哪里 |
| :-- | :-- | :-- |
| `rounded-sm` / `--radius-sm` | 5px | 键帽、极小标签 |
| `rounded-md` / `--radius-md` | 6px | 紧凑按钮、行内徽章、行内代码 |
| `rounded-lg` / `--radius-lg` | **8px** | 标准按钮、侧栏/导航项、输入框、Select、分段控件 |
| `rounded-xl` / `--radius-xl` | 12px | `StudioGroupCard`、看板卡片、代码/Diff 块、Popover、下拉菜单 |
| `--radius-sheet` | **14px** | 统一浮岛工作区画布（`.tboat-main` / `.tboat-settings-main` / `.tboat-sheet`） |
| `rounded-2xl` / `--radius-2xl` | 16px | 用户消息气泡、Dialog 弹窗、Command Palette |
| `--radius-composer` | **18px** | 悬浮毛玻璃 Composer 浮岛（`.studio-composer`） |
| `rounded-3xl` / `--radius-3xl` | 24px | 大型空态徽章 / 英雄区块（少用） |
| `rounded-full` | — | 胶囊 Chip、头像、状态圆点、开关、发送按钮 |

**嵌套规则**：内层圆角 = 外层圆角 − 内边距。例如 `rounded-2xl p-1` 的容器里放 `rounded-xl` 的子元素。

---

## 7. 阴影与层级

### 7.1 阴影阶梯（暖调、弥散、通透）

| 类名 | Token | 用在哪里 |
| :-- | :-- | :-- |
| `shadow-xs` | `--elev-xs` | 输入框、卡片、Chip 静止态 |
| `shadow-sm` | `--elev-sm` | Chip 悬停、分段控件选中块 |
| `shadow-md` | `--elev-md` | Composer、空态图标、可点击卡片悬停 |
| `shadow-lg` | `--elev-lg` | Popover、下拉菜单、登录卡、Composer 聚焦 |
| `shadow-xl` | `--elev-xl` | Dialog、Command Palette |

> 暗色模式下阴影自动加深；Popover 额外带 1px 顶部内高光。

### 7.2 层级（z 轴语义）

```
Canvas（0） → 卡片（xs） → Composer（md） → Popover/菜单（lg） → Dialog + 遮罩（xl）→ Toast
```

遮罩统一：`bg-black/35 backdrop-blur-[2px]`（配合 `.tboat-backdrop` 动效）。

---

## 8. 窗口布局

### 8.1 骨架

```
┌──────┬───────────────┬─────────────────────────────────────┬──────────────────┬────┐
│ Rail │ Sidebar       │ Header（44px）                       │ Inspector（可选） │ R  │
│ 48px │ 248px（可拖） ├─────────────────────────────────────┤ 364px（可拖）     │ 40 │
│      │               │                                     │ 文件│变更│终端    │ px │
│ 💬   │ 🔍 搜索 ⌘K  + │      Canvas（14px 浮岛画布）         │ 浏览器 540px      │    │
│ ▥    │ 项目 / 对话   │      · 对话流 / 看板 / Skill / 记忆  │                  │    │
│ ◇    │               │      · 底部 18px 浮岛 Composer       │                  │    │
│ 🧠   │               │                                     │                  │    │
│ 👥   │               │                                     │                  │    │
│ ⚙    │ 空间切换卡片  │                                     │                  │    │
├──────┴───────────────┴─────────────────────────────────────┴──────────────────┴────┤
│ Status Bar（26px，--bg-rail 无顶边）：引擎状态 · 分支 · 配额 · 工作区 · 版本         │
└────────────────────────────────────────────────────────────────────────────────────┘
```

### 8.1.1 统一浮岛工作区（Unified Floating Inset Shell）

所有视图共用同一 `--bg-rail` 外框和 `14px`（`--radius-sheet`）浮岛工作区，**禁止**在 `x = 48px, y = 0..44px` 的 macOS 红绿灯区域绘制任何竖线：

1. **带侧栏视图（`Chat` 侧栏展开、`Settings`）** — `data-shell="sidebar"`：
   - ActivityRail（`48px`）+ Sidebar / SettingsNav（`248px`）+ StatusBar（`26px`）合并为连续的 `--bg-rail` 外框，去除了彼此间的分隔线；
   - macOS 红绿灯（`x = 16..68px, y = 15..27px`）自然悬浮于无边框顶栏内，侧栏品牌内容以 `pl-[var(--chrome-mac-after-rail)]`（`36px`，距窗左 `84px`）避让；
   - 主工作区 `.tboat-main` / `.tboat-settings-main` 作为 `14px` 悬浮圆角画布（`margin: 8px 8px 4px 0`、hairline 边框、`--elev-sm`）；右侧 `InspectorDrawer` 与 `40px` `RightActivityRail` 位于浮岛内部。
2. **全宽视图（看板 / Skill / 记忆 / 群聊 / 侧栏折叠时的 `Chat`）** — `data-shell="full"`：
   - `.tboat-main` 退回外框背景（无边框、无圆角），顶部 `.tboat-hull-header`（`44px`、`bg-[var(--bg-rail)]`、`border-b-0`、`pl-[var(--chrome-mac-after-rail)]`）与左侧 `ActivityRail` 无缝融合；
   - 主体容器 `.tboat-sheet` 作为 `14px` 浮岛工作区画布（`margin: 0 8px 4px 0`、hairline 边框、`--elev-sm`）。

| 钩子类 | 元素 |
| :-- | :-- |
| `.tboat-rail` / `.tboat-rail-top` / `.tboat-rail-body` | 左侧 Activity Rail |
| `.tboat-sidebar` / `.tboat-sidebar-head` | 语境侧栏 |
| `.tboat-hull-header` | 全宽视图顶部无缝 `44px` 外框工具栏 |
| `.tboat-main` / `.tboat-settings-main` | 主工作区（`sidebar` 模式下即浮岛画布） |
| `.tboat-sheet` | 全宽视图内部 `14px` 浮岛工作区画布 |
| `.tboat-statusbar` | 底部 `26px` 状态栏 |

### 8.1.2 侧栏结构

1. 顶部 `44px`：品牌徽章 + 名称 + 折叠按钮（无底边）；
2. 搜索（`h-[34px] rounded-[9px]`，`⌘K`）+ **新建对话主按钮**（`size-[34px] studio-primary`）；
3. 分区（项目 / 我的需求 / 快速对话）行项 `rounded-lg`；
4. 底部仅保留 **空间切换卡片**（`h-10 rounded-xl`，通知与记忆入口已在左侧 `ActivityRail` 中，不再重复堆叠）。

### 8.2 固定尺寸（px，不随字号缩放）

| 变量 | 值 | 说明 |
| :-- | :-- | :-- |
| `--chrome-rail-w` | 48px | 左侧 Activity Rail |
| `--chrome-right-rail-w` | 40px | 右侧 Tool Rail |
| `--chrome-sidebar-w` | 248px | 侧栏与设置导航统一默认宽度 |
| `--chrome-header-h` | 44px | 工作区顶栏 / 面包屑 / 外框工具栏 |
| `--chrome-panel-header-h` | 44px | 面板标题栏 |
| `--chrome-modal-header-h` | 48px | 统一 Modal 对话框标题栏 |
| `--chrome-statusbar-h` | 26px | 底部状态栏 |
| `--chrome-mac-inset` | 84px | macOS 红绿灯总避让（窗左至内容起点） |
| `--chrome-mac-after-rail` | 36px | 紧邻 `48px` Rail 右侧容器的左内边距（`48 + 36 = 84px`） |
| `--desktop-inspector-width` | 364px | 右侧 Inspector |
| `--desktop-browser-inspector-width` | 540px | 内置浏览器面板 |

### 8.3 内容宽度

| 场景 | 最大宽度 |
| :-- | :-- |
| 对话流 / Composer | 跟随设置「对话宽度」，欢迎页 Composer `max-w-[680px]` |
| 设置内容区 | `max-w-[660px]` 居中 |
| 空态说明文字 | `max-w-[390px]` ~ `max-w-[420px]` |
| 登录卡 | `max-w-md`（448px） |

### 8.4 全页设置

点击 Rail 齿轮或 `⌘,`：保持 `data-shell="sidebar"` → 左侧 `248px`（`--chrome-sidebar-w`）设置导航（返回按钮、搜索 `⌘F`、三组分类）→ 右侧 `14px` 浮岛纯白画布 `.tboat-settings-main`（面包屑 `设置 / 分类` + 右上 ×）。不使用弹窗。

---

## 9. 组件规范

### 9.1 工具类速查

| 类名 | 视觉 | 何时用 |
| :-- | :-- | :-- |
| `.studio-control` | elevated 底 + control 边框 + xs 阴影；聚焦强调边 + 3px `--accent-ring` | 输入框容器、Select、工具栏按钮 |
| `.studio-nav-active` | `--bg-active` 底 + `--border-active` 描边 + `--accent-ink` 文字 | 任何"当前选中"的导航项 |
| `.studio-card` | card 底 + hairline + xs 阴影；可点击时悬停升 sm | 分组卡片、信息卡 |
| `.tboat-sheet` | `--bg-canvas` + `14px` `--radius-sheet` + hairline + sm 阴影 | 全宽视图中的浮岛工作区主体 |
| `.studio-composer` | `18px` `--radius-composer` 毛玻璃浮岛 + md 阴影；聚焦 3px `--accent-soft` + lg 阴影 | 对话输入框 |
| `.studio-pill-action` | 轻毛玻璃 `10px` 圆角胶囊 + xs 阴影；悬停提亮至 `--bg-elevated` | 欢迎页快捷提示胶囊（替代过重的 `.studio-popover`） |
| `.studio-popover` | 92% 不透明 + 模糊 + 顶部内高光 + lg 阴影 | 下拉、菜单、Palette、Dialog 面板 |
| `.studio-primary` | `--accent` 底 + `--accent-fg` 文字 + 内高光；悬停切换 `--accent-hover` | 主操作按钮（每个视图最多 1 个） |
| `.studio-kbd` | 小键帽，底边 2px | 快捷键提示 |
| `.studio-brand-tile` | 品牌渐变 + `--brand-fg`（纯白）+ 柔和投影 | 品牌徽章（用 `TBoatBadge` 组件） |
| `.studio-hero-glow` | 双光晕氛围底 | 欢迎页、未登录空态容器 |
| `.studio-gradient-text` | 渐变墨色文字 | 欢迎/登录主标题 |
| `.studio-press` | 显式色彩/边框过渡反馈 | 主按钮、显著按钮 |

> 这些类是**非 layer** CSS，优先级高于 Tailwind 工具类。若需覆盖其颜色/阴影，请改 Token，不要叠加工具类硬顶。

### 9.2 按钮

| 类型 | 高度 | 写法 | 场景 |
| :-- | :-- | :-- | :-- |
| 主按钮 | 36px | `studio-primary h-9 rounded-lg px-4 text-body-sm font-medium` | 提交、登录、创建 |
| 次按钮 | 32px | `studio-control h-8 rounded-md px-3 text-body-sm` | 取消、导出 |
| 幽灵按钮 | 28–32px | `rounded-md px-2.5 text-[var(--ink-secondary)] hover:bg-[var(--bg-hover)]` | 工具栏、行内操作 |
| 图标按钮 | 28px | `size-7 rounded-md` + 16px 图标 | 折叠、更多 |
| 危险按钮 | 32px | `bg-rose-600 text-white hover:bg-rose-700` | 删除确认（仅在 Dialog 内） |
| 发送按钮 | 28px | `size-7 rounded-full bg-[var(--accent)]` | Composer 右下 |

禁用态统一 `disabled:opacity-40 disabled:cursor-not-allowed`。

### 9.3 输入

- 容器：`rounded-md border border-[var(--border-control)] bg-[var(--bg-elevated)] px-3 py-2 text-body-sm`
- 聚焦：`focus:border-[var(--accent)] focus:shadow-[0_0_0_3px_var(--accent-ring)]`
- 占位符：`placeholder:text-[var(--ink-muted)]`
- 标签在上：`mb-1.5 text-caption font-medium text-[var(--ink-secondary)]`
- 错误：边框 `border-rose-400` + 下方 `text-caption text-rose-600`

### 9.4 设置类控件（`apps/desktop/.../StudioControls.tsx`）

| 组件 | 规格 |
| :-- | :-- |
| `StudioSwitch` | 36×20（`h-5 w-9`）轨道 / 16px 滑块；开 `--switch-on`（强调色），关 `--switch-off` |
| `StudioSelect` | 高 32px（`h-8 rounded-lg`），`studio-control` 风格 |
| `StudioSegmented` | 连通式浅底轨道（`bg-[var(--bg-subtle)] rounded-lg p-0.5`）+ 浮起滑块（`bg-[var(--bg-elevated)] shadow-xs`） |
| `StudioCheckbox` | 选中填充 `--accent` |
| `StudioGroupCard` | `rounded-xl border-hairline bg-card shadow-xs`，内部 `divide-y` |
| `StudioSettingRow` | 最小高 44px，`px-4 py-2.5`；左标题 13px + 说明 12px muted；右侧控件 |
| `StudioValueButton` | 无边框值 + `›`，用于跳转型设置 |
| `StudioSectionHeader` | 分组小标题 `text-caption text-[var(--ink-muted)]` |

### 9.5 导航

- **Activity Rail**：按钮 32px `rounded-lg`、图标 17px；选中态 = `studio-nav-active` + 左侧 3px 强调色指示条；角标为 6px 状态圆点。
- **侧栏项**：`rounded-md px-2 py-[var(--sidebar-item-py)] text-body-sm`；选中 `studio-nav-active`；分组标题 `text-micro text-[var(--ink-muted)]`。

### 9.6 Composer（对话输入）

- 外壳 `.studio-composer`（24px 圆角毛玻璃浮岛）；内部无边框 textarea，`text-body`。
- 底栏左：引擎 / 模型 / 权限等扁平选择器（`text-body-sm`，悬停 `--bg-hover`）。
- 底栏右：工具图标 + 圆形发送按钮。

### 9.7 消息

| 角色 | 样式 |
| :-- | :-- |
| 用户 | 右对齐气泡（最大宽 82%）`rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-subtle)] px-4 py-2.5 text-body` |
| 助手 | 无气泡，左对齐，`.tboat-prose` 排版 |
| 系统 | 居中胶囊 `rounded-full bg-[var(--bg-subtle)] px-3 py-1 text-caption text-[var(--ink-muted)]` |
| 思考中 | `.tboat-shimmer-text` 流光文字 |

### 9.8 Markdown（`.tboat-prose`）

- 正文 `text-body` 行高 1.7；标题 600 字重，h1 1.28em / h2 1.12em / h3 1.02em。
- 链接：`--accent-ink` + 半透明下划线，悬停实线。
- 行内代码 `.tboat-inline-code`：浅底 + hairline 边 + 强调色文字。
- 引用：左侧 3px `--accent-ring` 竖线。
- 表格：hairline 边框，表头 `--bg-subtle`。

### 9.9 浮层

| 组件 | 规格 |
| :-- | :-- |
| 下拉菜单 / Popover | `studio-popover rounded-lg p-1`；菜单项 `rounded-md px-2 py-1.5 text-body-sm` |
| Dialog | `studio-popover rounded-2xl shadow-xl`；标题 `text-title-sm`；底部按钮右对齐 |
| Command Palette | 同 Dialog，最大宽 560px，距顶 12vh，顶部大输入框 |
| Toast | 右下角，`rounded-lg`，带 4s 进度条，悬停暂停 |
| Tooltip | 原生 `title` 即可；复杂提示用 Popover |

### 9.10 空态

两类，**不要混用**：

**A. 品牌空态**（欢迎页、未登录页）

```tsx
<div className="studio-hero-glow flex flex-1 flex-col items-center justify-center p-8 text-center">
  <div className="mb-5 flex size-14 items-center justify-center rounded-[18px] border border-[var(--border-active)] bg-[var(--bg-elevated)] text-[var(--accent-ink)] shadow-md">
    <Icon className="size-6" />
  </div>
  <h2 className="text-title font-semibold text-[var(--ink-primary)]">标题</h2>
  <p className="mt-2 max-w-[420px] text-body-sm leading-relaxed text-[var(--ink-secondary)]">说明</p>
  <button className="studio-primary mt-6 h-9 rounded-lg px-4 text-body-sm font-medium">主操作</button>
</div>
```

**B. 列表空态**（筛选无结果、暂无数据）：无光晕、无徽章，只有 muted 图标 + 一行 `text-caption` 说明。

### 9.11 标签 / Chip

| 类型 | 写法 |
| :-- | :-- |
| 中性标签 | `rounded-full bg-[var(--bg-subtle)] px-2 py-0.5 text-micro text-[var(--ink-secondary)]` |
| 强调标签 | `rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-micro text-[var(--accent-ink)]` |
| 状态标签 | 见 [3.5](#35-语义状态色直接用-tailwind-色板) |
| 建议任务 Chip | `rounded-full border-hairline bg-elevated shadow-xs pl-2 pr-3.5 py-1.5`，左侧 20px 浅橙圆形图标底座 |

---

## 10. 动效

### 10.1 曲线与时长

| Token | 值 | 用途 |
| :-- | :-- | :-- |
| `--ease-editorial` / `--ease-snappy` | `cubic-bezier(0.22, 1, 0.36, 1)` | 颜色、边框、常规过渡 |
| `--ease-out-expo` | `cubic-bezier(0.16, 1, 0.3, 1)` | 进场、抽屉、视图切换 |
| `--ease-spring` | `cubic-bezier(0.28, 1.24, 0.46, 1)` | Chip、Popover 弹出（轻微回弹） |
| `--dur-instant` | 90ms | 按下反馈 |
| `--dur-fast` | 140ms | 悬停颜色 |
| `--dur-base` | 190ms | 阴影、展开 |
| `--dur-panel` | 230ms | 面板、抽屉、浮岛进场 |

### 10.2 动效类

| 类名 | 用途 |
| :-- | :-- |
| `.animate-fade-up` / `.animate-fade-in` | 通用进场 |
| `.animate-hero-item` | 欢迎页逐项进场（配 `--stagger-i`，间隔 45ms） |
| `.animate-card-in` | 卡片列表逐项进场（间隔 28ms） |
| `.animate-msg-user` / `.animate-msg-assistant` | 消息进场 |
| `.animate-view-enter` / `.animate-tab-enter` | 视图 / 标签切换 |
| `.animate-pop-in` / `.animate-chip-in` | 弹出物 |
| `.animate-drawer-right` | 右侧抽屉 |
| `.animate-toast-in` / `.animate-toast-out` | Toast |
| `.tboat-shimmer-text` | 运行中流光文字 |
| `.tboat-live-dot` | 在线状态脉冲圆点 |
| `.studio-press` / `.studio-press-subtle` | 按下反馈 |

### 10.3 规则

- 悬停只变颜色/边框/阴影，**不位移、不缩放、不旋转**。
- 系统开启「减少动态效果」时，所有动画自动降为 0.01ms，流光文字退化为静态。

---

## 11. 图标与品牌素材

### 11.1 功能图标

- 统一 `lucide-react`。
- 尺寸：14px（行内）/ 16px（按钮、导航）/ 17px（Rail）/ 24px（空态）。
- 线宽：默认 `strokeWidth={1.5}`，选中态可加到 `1.85`。
- 颜色继承文字色，不单独上色（状态图标除外）。

### 11.2 品牌组件（`BrandMark.tsx`）

| 组件 | 用途 |
| :-- | :-- |
| `TBoatBadge` | **首选**。品牌渐变（随皮肤）圆角方块 + 白色帆船。侧栏 22px、设置 22px、欢迎页 56px |
| `TBoatMark` | 单色帆船线稿（暗色自动反白），用于极小或单色场景 |
| `TBoatAppIcon` | 统一映射到 `TBoatBadge`（紫蓝渐变圆角方块 + 白色帆船），与系统 Dock/应用图标保持一致 |
| `EngineIcon` | Codex / Antigravity 引擎徽标 |
| `EnterpriseHubIcon` / `SkillsSparkIcon` | 企业空间 / Skill 模块徽标 |

### 11.3 素材文件（`packages/design-system/assets/icons/`）

| 文件 | 内容 |
| :-- | :-- |
| `tboat-logo.png` | 单色折纸帆船（透明底） |
| `tboat-app-icon.png` | Iris 品牌渐变圆角方块 + 白色帆船（统一系统与应用内 App 图标） |
| `engine-codex.png` | Codex 六边形徽标 |
| `engine-antigravity.png` | Antigravity 棱镜轨道徽标 |
| `enterprise-hub.png` | 协作节点徽标 |
| `skills-spark.png` | 模块菱形徽标 |

> 新增透明底素材必须用本地 Codex CLI 的 `image_generation` 生成真 RGBA（见全局规则），禁止纯色底抠图。

---

## 12. 可访问性

| 项 | 要求 |
| :-- | :-- |
| 对比度 | 正文 ≥ 4.5:1（`ink-primary`/`ink-secondary` 在所有表面上均满足）；`ink-muted` 只用于辅助信息 |
| 焦点 | 所有 `button` / `a` / `[role=button]` 键盘聚焦时显示 2px `--accent-ring` 外框（全局已内置） |
| 文本选区 | 使用 `--accent-ring` 浅橙 |
| 点击区域 | 最小 28×28px |
| 图标按钮 | 必须带 `aria-label` 或 `title` |
| 状态 | 不能只靠颜色表达，配合文字或图标 |
| 动效 | 尊重 `prefers-reduced-motion` |

---

## 13. 该做 / 不该做

| ✅ 该做 | ❌ 不该做 |
| :-- | :-- |
| `text-[var(--ink-muted)]` | `text-gray-400`、`text-[#999]` |
| `text-body-sm` | `text-[13px]`、`text-sm` |
| 主按钮用 `.studio-primary` | `bg-blue-600`、`bg-indigo-500`、任何蓝紫色 |
| 选中项用 `.studio-nav-active` | 自己拼 `bg-orange-100 text-orange-700` |
| 强调色文字用 `--accent-ink` | 强调色文字用 `--accent` |
| 卡片用 `.studio-card` + `rounded-xl` | `shadow-2xl`、`rounded-3xl` 的大卡片 |
| 每个视图 1 个主按钮 | 一屏多个强调色按钮抢焦点 |
| 光晕只放空态 | 在对话流、看板里加渐变背景 |
| 状态色只表示状态 | 用 emerald 做分类标签、用 rose 做装饰 |
| 悬停只变色 | `hover:-translate-y-1`、`hover:scale-105` |
| 分隔用 1px hairline | 2px 以上的分隔线、多重边框叠加 |
| 改主题改 `tokens.css` | 在组件里写 `dark:bg-[#xxx]` 覆盖 |

---

## 14. 文件地图与修改指南

### 14.1 文件结构

```
packages/design-system/
├── DESIGN.md              ← 本文档
├── package.json           ← 依赖 @fontsource-variable/inter
├── scripts/gen-skins.py   ← 皮肤生成脚本
├── assets/icons/*.png     ← 品牌与模块素材
├── assets/parallax/       ← 视差图层（harbor-* / deck-* / 水墨 ink-*）
└── src/
    ├── index.css          ← 入口：字体 + 下列 4 个文件
    ├── tokens.css         ← 默认皮肤颜色 + 字号 / 圆角 / 密度 / 曲线
    ├── skins.css          ← 其余皮肤含 shuimo 颜色（脚本生成，勿手改）
    ├── shuimo.css         ← 水墨结构层：平铺外壳 / 衬线 / 印章 / 水墨图层混合
    ├── surfaces.css       ← .studio-* 工具类
    ├── motion.css         ← 动画关键帧与 .animate-* 类
    └── prose.css          ← Markdown 排版 .tboat-prose
```

### 14.2 常见修改

| 我想… | 改哪里 |
| :-- | :-- |
| 换/新增皮肤 | 改 `scripts/gen-skins.py` 的 `SKINS` / `NEUTRALS` 后运行脚本；新增皮肤还需在 `SkinPreference` 类型、`store.ts` 的 `VALID_SKINS`、设置页 `SKIN_OPTIONS` 与 i18n 中登记 |
| 调整整体明暗 | `tokens.css` 的 `--bg-*` 与 `--ink-*` |
| 圆角更方/更圆 | `tokens.css` `@theme` 中的 `--radius-*` |
| 阴影更轻/更重 | `tokens.css` 的 `--elev-*` |
| 改某类组件外观 | `surfaces.css` 对应 `.studio-*` |
| 改 Markdown 样式 | `prose.css` |
| 新增 Token | 在 `:root` 与 `.dark` 各定义一次；需要 Tailwind 类名时在 `@theme inline` 中映射 |

### 14.3 变更流程

1. 修改 Token / 工具类；
2. 同步更新本文档对应章节；
3. `npm run build:web && npm run build:desktop` 确认构建通过；
4. 亮色、暗色各检查：欢迎页、设置页、看板、Skill、登录页。
