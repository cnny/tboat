# TBoat 多文件 Skill Bundle 共享架构设计文档

> **状态**：设计定稿（Phase 1 架构与协议契约基线）  
> **适用代码库**：TBoat 开源 Monorepo 根目录（`@tboat/protocol`, `@tboat/server`, `@tboat/connector`, `@tboat/admin`, `@tboat/desktop`）  
> **核心原则**：零 LLM 服务端（BYOS）、PostgreSQL Fail-Closed RLS 多租户隔离、100% 向后兼容既有单文件 `SKILL.md`、保护用户本地非托管文件、保持 Antigravity KV-Cache 静默保护机制。

---

## 1. 目标与向后兼容（Goals & Backward Compatibility）

### 1.1 建设目标

当前 TBoat 的 Skill（`skills` / `skill_versions` 表与 `apps/connector/src/sync/skill-sync.ts`）仅支持单个 Markdown 文本（`SKILL.md`）。随着企业团队将真实工程工作流沉淀为 Skill，单一文档已无法承载：
1. **配套可执行脚本与校验工具**（`scripts/*.sh`, `scripts/*.py`, `scripts/*.mjs` 等）；
2. **模板、参考文档与静态资产**（`references/*.md`, `templates/*`, `assets/*.png` 等）；
3. **模块化的子 Skill**（同包内嵌 `sub/<name>/SKILL.md` 或跨 Skill 复用依赖 `requires`）；
4. **安全治理闭环**（脚本强审、服务端签名验签、按团队/部门/节点/目标的 Docs-Only 裁剪策略、多文件 Diff 审核）。

本方案将 TBoat Skill 演进为 **“Version = File Bundle”** 模型，同时确保升级平滑无破坏。

### 1.2 100% 向后兼容契约

| 兼容维度 | 既有实现 | Bundle 演进策略 |
| --- | --- | --- |
| **存量单文件 Skill 数据** | `skills.content` / `content_hash` 与 `skill_versions.content` / `content_hash` 仅有单文本，`bundle_files` 为 `NULL` | 读路径自动将 `bundle_files IS NULL` 视作 1-file Bundle：`[{ path: 'SKILL.md', sha256: contentHash, size: utf8Bytes(content), mode: 0o644, isExecutable: false, mimeType: 'text/markdown' }]`，`entry: 'SKILL.md'`，按规范即时计算确定性 `bundleHash`，无需停机数据回填。 |
| **旧版 Connector 客户端** | 仅调用 `GET /api/v1/connector/skills/manifest` 与 `GET /api/v1/connector/skills/:id/content` | 服务端继续维护 `skills.content` / `content_hash` / `skill_versions.content` / `content_hash` 为根 `SKILL.md` 原文与 SHA-256；`SkillManifestResponse` 与 `SkillManifestEntry` 所有新增字段均为可选（`.optional()`），旧版 Connector 忽略未知字段，仍可拉取根 `SKILL.md` 正常工作。 |
| **新版 Connector 对接旧服务端** | 旧服务端无 `bundleHash` / `files` / `signature` 字段，也无 `/blobs` 路由 | Connector 检测到 `entry.files` 缺失时自动回退至单文件 `getSkillContent(skillId)` 流程；检测到 `manifest.signature` 缺失时在默认 `if_signed` 模式下平滑放行并记录提示日志。 |
| **既有提交接口** | `POST /api/v1/skills`、`POST /api/v1/connector/skills/drafts`、`POST /api/v1/teams/:teamId/skills/drafts` 仅传 `{ content }` | 保留原必填 `content` 字段兼容所有旧调用方及 MCP 工具；新增可选 `bundleFiles` / `bundleHash` / `requires` 字段，并额外提供面向文件夹/Zip 的专用 Bundle 接口。 |
| **本地托管元数据文件** | `apps/connector/src/sync/skill-sync.ts:35` 使用 `.tboat-managed.json`（`TBOAT_MANAGED_METADATA_FILE`） | **延续扩展 `.tboat-managed.json`**（新增 `managedFiles`, `bundleHash`, `previousBundleHashes`, `docsOnly`, `subSkills`, `requires`, `manifestSignature`, `signingKeyId`），不引入冲突的第二套元数据文件名。对于无 `managedFiles` 字段的旧 `.tboat-managed.json`，视作仅托管 `['SKILL.md']`。同时在校验器中将 `.tboat-managed.json` 与 `.tboat-skill.json` 均列为禁止上传的保留路径。 |
| **能力发现** | `packages/protocol/src/server-info.ts` `SERVER_CAPABILITIES` | 新增 `'skill_bundles'` 能力标识；`ServerInfoResponseSchema` 本身接受 `z.array(z.string().min(1))` 且 `.passthrough()`，旧客户端安全忽略。 |

---

## 2. 数据模型："Version = File Bundle" 与内容寻址去重

### 2.1 核心文件对象 `SkillBundleFile`

每个 Skill 版本对应一个不可变的有序文件清单 `SkillBundleFile[]`（固定入口 `entry: 'SKILL.md'`）：

```ts
export interface SkillBundleFile {
  /** 规范化 POSIX 相对路径，例如 'SKILL.md', 'scripts/deploy.sh', 'sub/lint/SKILL.md' */
  path: string;
  /** 原始文件字节的 64 位小写十六进制 SHA-256 */
  sha256: string;
  /** 精确字节长度（>= 0） */
  size: number;
  /** POSIX 权限位：仅允许 0o644 (420) 或 0o755 (493) */
  mode: 420 | 493;
  /** 是否具有可执行位（与 mode === 0o755 一致） */
  isExecutable: boolean;
  /** 服务端/上传端结合内容（如 `#!` shebang）与路径/扩展名判定的脚本标记；保障 `0644` 的 `#!` 脚本在无文件字节场景（Docs-Only 裁剪 / Diff）下不漏判 */
  isScript?: boolean;
  /** 可选 MIME 类型，例如 'text/markdown'、'text/x-shellscript'、'image/png' */
  mimeType?: string;
}
```

### 2.2 确定性 `computeBundleHash(files)`

在 `@tboat/protocol`（`packages/protocol/src/skill-bundles.ts`）中提供浏览器与 Node 同构的纯函数 `computeBundleHash`（内置符合 FIPS 180-4 的纯 TypeScript 同步 SHA-256，不依赖 `node:crypto`，保证 Admin 浏览器端、Desktop 渲染端、Connector 与 Server 计算结果逐比特一致）：

1. 按 `path` 的标准码点升序排序（`a.path < b.path ? -1 : a.path > b.path ? 1 : 0`，严禁使用依赖系统 Locale 的 `localeCompare`）。
2. 构造规范化文本：
   ```text
   tboat-skill-bundle-v1\n
   <path>\0<sha256_lower>\0<size_decimal>\0<mode_octal>\n
   ...
   ```
   示例：
   ```text
   tboat-skill-bundle-v1\n
   SKILL.md\0e3b0c442...\01280\0644\n
   scripts/check.sh\09f86d081...\0412\0755\n
   ```
3. 对 UTF-8 编码后的规范化文本计算 SHA-256，输出 64 字符小写十六进制字符串。

**特性保障**：
- 文件列表顺序无关（排序规范化）；
- 路径、内容、体积、可执行权限位任一变更都会改变 `bundleHash`（例如仅将脚本 `chmod +x` 即可触发节点增量同步）；
- `\0` 分隔符在合法路径/哈希/数字中均被禁止，杜绝拼接歧义（injective canonical encoding）；
- 单文件旧 Skill 与仅含 `SKILL.md` (`0o644`) 的新 Bundle 得出完全一致的 `bundleHash`。

### 2.3 内容寻址 Blob 去重与多租户 RLS

**关键安全约束**：检查 `apps/server/src/db/rls.ts` 可知，TBoat 所有业务表均注册在 `TEAM_ID_RLS_TABLES` 中并启用基于 `app.current_team_id` 的 Fail-Closed RLS（通过 `tboat_app` 非特权角色强制隔离）。如果 Blob 表采用全局无 `team_id` 主键，将破坏租户删除级联、绕过 RLS 且引发跨租户存在性探测（通过 `/blobs/check` 探测其他企业是否上传过某文件哈希）。

因此，内容寻址存储严格按 **租户内去重**：
- **`skill_blobs` 表**：复合主键 `(team_id, sha256)`，带 `team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE`，纳入 `TEAM_ID_RLS_TABLES`。
- 原始字节使用 PostgreSQL `BYTEA` 存储（避免 Base64 33% 体积膨胀），配合 `size_bytes`, `mime_type`, `is_text`, `created_by_user_id`, `created_at`。
- 同一团队内，无论是同一 Skill 从 v1 升级到 v2（仅改 `SKILL.md` 而复用 20 个脚本/图片），还是多个 Skill 共享同一份公共脚本/资产，都只存一份 `skill_blobs` 记录（`INSERT ... ON CONFLICT (team_id, sha256) DO NOTHING`）。
- **`skill_version_files` 表**：建立 `skill_version_id -> (team_id, sha256)` 关系索引，通过外键 `FOREIGN KEY (team_id, sha256) REFERENCES skill_blobs(team_id, sha256) ON DELETE RESTRICT` 保证版本历史回滚、Diff 对照所需的 Blob 绝不会被误删。
- **`skill_versions.bundle_files`（JSONB 冗余快照）**：同步缓存排好序的 `SkillBundleFile[]`（含每个文件的 `isScript` 标记），使 `getNodeSkillManifest` 和版本列表查询保持单次查询零 N+1 关联，与现有 `nodes.installed_agents` / `skill_versions.merged_skill_ids` 风格一致。
- **发布与回滚时的 Bundle 同步约束（`apps/server/src/routes/skills.ts:reviewVersion`）**：
  - **发布（`publish`）**：必须将 `skill_versions` 的全部 Bundle 摘要列（`bundleHash`, `fileCount`, `totalSizeBytes`, `containsScripts`, `scriptCount`, `subSkills`, `requires`）镜像更新至 `skills` 表；
  - **回滚（`rollback`）**：TBoat 回滚会插入一条 `version = currentVersion + 1` 的新 `skill_versions` 行。实现时**必须**将源版本 `source` 的全部 Bundle 列（`bundleHash`, `bundleFiles`, `fileCount`, `totalSizeBytes`, `containsScripts`, `scriptCount`, `subSkills`, `requires`）完整复制到新版本行，同时将 `skill_version_files` 中归属 `source.id` 的所有文件行复制绑定到新版本 `id`（复用同一批不可变 `skill_blobs`），更新 `skills` 镜像列，并在回滚发布前重新执行 `requires` 存在性/版本约束/环检测校验。

### 2.4 增量上传与增量下载

- **增量上传（CLI 与 Admin UI 共用）**：
  1. 客户端遍历目录/文件并本地计算每个文件的 `sha256`（使用 `@tboat/protocol` 的 `sha256Hex` 或 Node `crypto`）；
  2. 调用 `POST /api/v1/skills/blobs/check`（或 Connector 端 `POST /api/v1/connector/skills/blobs/check`）传入 `{ hashes: string[] }`，返回 `{ existing: string[], missing: string[] }`；
  3. 仅对 `missing` 列表逐个调用 `PUT /api/v1/skills/blobs/:sha256`（`application/octet-stream`）上传，服务端重算 SHA-256 校验一致后写入 `skill_blobs`；
  4. 最后提交轻量的 Bundle 元数据 JSON（引用 `sha256`）创建版本草稿或发布。
  5. 对小体积提交（<= 4 MiB）也支持单请求内联 `contentText` / `contentBase64`，降低前端表单复杂度。
- **增量下载（Connector 同步）**：
  1. `GET /api/v1/connector/skills/manifest` 直接携带每个 Skill 的有效 `files: SkillBundleFile[]`（或在未携带时调用 `GET /api/v1/connector/skills/:id/bundle` 获取）；
  2. 同步升级时，Connector 优先复用当前托管目录 `<skillDir>/<path>` 中 SHA-256 匹配的未变更文件，其次复用本地内容寻址缓存 `~/.tboat/cache/skill-blobs/<sha256>`（校验真实 SHA-256 后复用）；
  3. 仅对本地缺失的哈希发起下载：小文件（单文件 <= 256 KiB 且批总量 <= 2 MiB，最多 50 个）合并走 `POST /api/v1/connector/skills/:id/blobs/batch` 一次 RTT 拉回，大文件走流式 `GET /api/v1/connector/skills/:id/blobs/:sha256`（附带 `ETag: "<sha256>"` 与 `Cache-Control: private, max-age=31536000, immutable`）。

---

## 3. 子 Skill（双模式）与跨 Skill 依赖

### 3.1 模式 A：包内嵌入式子 Skill（Embedded Sub-Skills）

- **目录约定**：Bundle 根目录必须包含 `SKILL.md`；包内任意嵌套子目录中的 `SKILL.md`（例如 `sub/lint/SKILL.md`、`sub/deploy/SKILL.md`、`skills/helper/SKILL.md`，路径深度 `<= 6`）自动识别为嵌入式子 Skill。
- **元数据提取**：`@tboat/protocol` 提供 `extractEmbeddedSubSkills(files)`：
  - 匹配 `/^.+?\/SKILL\.md$/`（排除根目录 `SKILL.md`）；
  - 解析子 `SKILL.md` YAML frontmatter 中的 `name` 与 `description`，默认 `slug` 取父级目录名（例如 `sub/lint/SKILL.md` -> `lint`）；
  - 写入 `skill_versions.sub_skills` 与 `skills.sub_skills`（`SkillSubSkillInfo[]`），展示在 Admin/Desktop 详情与 `AGENTS.md` 索引中。
- **原子生命周期**：所有嵌入式子 Skill 随父 Skill 版本原子打包、原子审核、原子发布与原子回滚；每个子 `SKILL.md` 与根 `SKILL.md` 同样接受敏感信息与高危命令扫描。
- **落盘规则**：Connector 同步时，嵌入式子 Skill 的 `SKILL.md` 按字节原样写入，**绝不**调用 `nativeSkillContent` 改写其 frontmatter。

### 3.2 模式 B：跨 Skill 依赖（Cross-Skill `requires`）

#### 3.2.1 声明语法与版本约束

在根 `SKILL.md` 的 YAML frontmatter 中通过 `requires` 声明（同时支持提交 API 显式传入 `requires`，若同时存在且有差异，以显式字段或解析合并校验并保持 `SKILL.md` frontmatter 一致）：

```yaml
---
name: release-orchestrator
description: End-to-end release workflow
requires:
  - git-conventions
  - deploy-helper@^2
  - security-baseline@>=3
  - schema-check@=1
---
```

同样支持 YAML 行内数组形式：`requires: [git-conventions, deploy-helper@^2]`。

**TBoat 整数版本约束语义**（对应 `skill_versions.version` 正整数 `1, 2, 3, ...`）：
| 语法 | 解析结果 | 匹配条件（publishedVersion = `v`） |
| --- | --- | --- |
| `slug` / `slug@*` / `slug@latest` | 无约束 | `v >= 1` |
| `slug@=3` / `slug@3` / `slug@v3` | 精确匹配 | `v === 3` |
| `slug@>=2` | 下界匹配 | `v >= 2` |
| `slug@<=5` | 上界匹配 | `v <= 5` |
| `slug@>2` / `slug@<5` | 严格不等 | `v > 2` / `v < 5` |
| `slug@^2`（或 `^2.0.0`） | 兼容下界（TBoat 单调递增整数版本） | `v >= 2` |

解析与匹配均由 `@tboat/protocol` 的 `parseSkillRequiresFromFrontmatter`、`parseSkillDependencySpec`、`matchesSkillVersionConstraint` 统一实现。

#### 3.2.2 校验与环检测（Save / Draft / Publish / Rollback）

所有变更均在现有 `lockSkillCatalog(tx, teamId)` 事务锁内执行：
1. **数量与合法性**：单 Skill 直接依赖上限 `SKILL_BUNDLE_MAX_REQUIRES = 20`，每个 `slug` 必须满足 `SKILL_SLUG_REGEX`，严禁自依赖（`dep.slug === skill.slug`）。
2. **可见范围安全边界（防越权核心规则）**：
   - 全公司 Skill（`scope = 'team'`, `departmentId = NULL`）**只能**依赖全公司 Skill，严禁依赖部门 Skill 或私有 Skill；
   - 部门 Skill（`departmentId = D`）只能依赖全公司 Skill 或同部门 `D` 的 Skill；
   - 违反范围边界直接返回 `422 skill_dependency_scope_mismatch`。
3. **存在性与版本约束检查**：
   - **提交草稿时**：校验目标 `slug` 在可见范围内存在且无环（允许目标处于草稿或已发布，若目标未满足版本约束给出结构化警告，若目标完全不存在或跨范围返回 `422`）；
   - **正式发布 / 回滚时**：所有直接及传递依赖必须为 `status = 'active'`、存在满足版本约束的 `publishedVersion` 且通过 `activePublishedSkill`（引用知识未失效），否则返回 `422 skill_dependency_unsatisfied`。
4. **环检测（三色 DFS）**：
   - 加载团队内所有 `active` Skill 的依赖邻接表（替换待保存 Skill 的出边为新 `requires`），调用 `@tboat/protocol` 的 `detectSkillDependencyCycle(graph, skill.slug)`；
   - 若检测到环（例如 `a -> b -> c -> a`），返回 `422`：
     ```json
     {
       "error": "skill_dependency_cycle",
       "message": "Skill dependency cycle detected: a -> b -> c -> a",
       "cycle": ["a", "b", "c", "a"]
     }
     ```
   - 同时限制最大传递深度 `SKILL_BUNDLE_MAX_DEPENDENCY_DEPTH = 8`。

#### 3.2.3 服务端自动依赖展开（Node Manifest & Mandatory Skills）

- **Manifest 展开（`apps/server/src/services/node-skills.ts:getNodeSkillManifest`）**：
  1. 先按现有 `nodeSkillFilter(db, node)` 查询节点有权限看到的全部已发布活跃 Skill；
  2. 基于 `requires` 在该可见集合内执行 `expandSkillDependencies`（**严禁**突破 `nodeSkillFilter` 权限边界）；
  3. **Agent 目标传递**：若 Skill A（`targetAgents: ['codex', 'antigravity']`）依赖 Skill B（`targetAgents: ['codex']`），服务端在 B 的 `SkillManifestEntry` 上填充 `dependencyTargetAgents: ['antigravity']`（即并入引用者的 `targetAgents`），使 Connector 在同步 Antigravity 目录时一并同步 B，避免 Agent 执行 A 时找不到依赖 B；
  4. **缺失依赖标记**：若某已发布 Skill A 的依赖 B 后续被停用/撤回或不再满足约束，在 A 的 Manifest 条目中标记 `missingDependencies: ['b']`，便于客户端与管理端告警提示。
- **必用 Skill 展开（`getMandatorySkillsForSession`）**：
  - 当团队必用 Skill 或阶段 `mandatorySkillIds` 包含 A 且 A 依赖 B 时，服务端自动将传递依赖 B 一并纳入 `mandatorySkills` 列表与 `AGENTS.md` 索引，确保 Agent 上下文完整。

---

## 4. 发布链路与严格校验（Publishing & Validation）

### 4.1 两种发布入口

#### 入口一：Admin Web UI（`apps/admin/src/Assets.tsx` + `SkillBundleEditor.tsx`）
- **文件夹上传**：支持拖拽文件夹或点击 `<input type="file" webkitdirectory multiple />`，浏览器端读取所有文件并应用 `.skillignore`（及默认忽略规则）过滤，使用 `@tboat/protocol` 的 `normalizeBundleFilePath` / `validateSkillBundleManifest` / `sha256Hex` 即时预检。
- **Zip 包上传**：支持上传 `.zip` 归档，通过 `POST /api/v1/skills/bundles/inspect-zip`（或直接随创建提交 `POST /api/v1/skills/bundles/upload-zip`）由服务端流式解压、防 Zip Bomb、校验并返回可预览的文件树与草稿结果。
- **多文件树预览与在线编辑**：
  - 左侧目录树（区分根 `SKILL.md`、嵌入式子 Skill 图标、脚本警示图标、静态资源图标、可执行位 `+x` 标记）；
  - 右侧支持文本/Markdown/脚本在线编辑、新建/重命名/删除文件、脚本 `+x` 权限开关、图片预览（Data URL / Blob URL）；
  - 实时展示解析出的 `requires` 依赖列表、嵌入式子 Skill 列表、是否触发脚本审批提示；
  - 提交时自动走 `/api/v1/skills/blobs/check` -> 增量上传缺失 Blob -> 提交 Bundle 版本。

#### 入口二：Connector CLI（`apps/connector/src/cli.ts` + `src/sync/skill-publish.ts`）
- 在 `apps/connector/package.json` 的 `bin` 中保留 `"tboat-connector": "./dist/cli.js"` 并新增 `"tboat": "./dist/cli.js"` 别名，使以下命令均可使用：
  ```bash
  tboat skill publish <dir> [options]
  tboat-connector skill publish <dir> [options]
  npm run connector -- skill publish <dir> [options]
  ```
- **支持参数**：
  - `--slug <slug>`（默认取根 `SKILL.md` frontmatter `name` 或目录名 slugify）
  - `--name <name>` / `--description <desc>`（默认取根 `SKILL.md` frontmatter）
  - `--enforcement optional|mandatory`（默认 `optional`）
  - `--agents codex,antigravity,claude`（默认 `codex,antigravity`）
  - `--change-summary <text>`
  - `--publish`（CLI 提交时带 `sourceOrigin: 'manual'` 与 `publishImmediately: true`，触发服务端完整 `computeSkillReviewReasons` 与 RBAC 校验；若命中脚本审批/高危/策略限制则给出清晰提示或加 `--draft-on-review` 自动降级为草稿）
  - `--dry-run`（仅本地扫描、应用 `.skillignore`、校验路径/大小/扩展名/敏感词并打印文件树与 `bundleHash`，不上传）
  - `--json`（机器可读输出）
- **`.skillignore` 规则**：
  - 复用 `@tboat/protocol` 中的 `parseSkillIgnore` / `shouldIgnoreSkillPath`；
  - 自动内置默认忽略：`SKILL_BUNDLE_DEFAULT_IGNORES`（`.git/`, `node_modules/`, `.DS_Store`, `Thumbs.db`, `__MACOSX/`, `__pycache__/`, `*.pyc`, `*.pyo`, `.venv/`, `.tboat-managed.json`, `.tboat-skill.json`, `SKILL.md.disabled`）；
  - 若 `<dir>/.skillignore` 存在，解析注释 `#`、空行、否定规则 `!`、目录尾斜杠 `/`、锚定前缀 `/` 与通配符 `*` / `**` / `?`；
  - 根 `SKILL.md` 不可被 `.skillignore` 忽略。
- **上传步骤**：`lstat` 递归遍历（遇到软链接直接报错退出，绝不跟随）-> 本地预检 -> `POST /api/v1/connector/skills/blobs/check` -> 并发上传缺失 Blob（上限 4 路并发，`PUT /api/v1/connector/skills/blobs/:sha256`）-> 提交 `POST /api/v1/connector/skills/drafts`（携带 `bundleFiles`, `bundleHash`, `requires`）。

### 4.2 服务端权威校验规范

服务端对所有来源（Web 表单、Zip 上传、Connector CLI、MCP）执行统一、不可绕过的校验管线（位于 `apps/server/src/services/skill-bundles.ts`）：

1. **配额与 Zip Bomb 防护**：
   | 限制项 | 协议常量 | 默认值 |
   | --- | --- | --- |
   | 单 Bundle 最大文件数 | `SKILL_BUNDLE_MAX_FILES` | `100` |
   | 单文件最大体积 | `SKILL_BUNDLE_MAX_FILE_BYTES` | `2 MiB` (`2,097,152` B) |
   | 单 Bundle 解压后总体积 | `SKILL_BUNDLE_MAX_TOTAL_BYTES` | `10 MiB` (`10,485,760` B) |
   | Zip 压缩上传体积上限 | `SKILL_BUNDLE_MAX_ZIP_BYTES` | `8 MiB` (`8,388,608` B) |
   | Zip 解压膨胀比上限 | `SKILL_BUNDLE_MAX_ZIP_EXPANSION_RATIO` | `20x`（超过且解压字节 > 1 MiB 立即中止） |
   | 单路径最大长度 / 最大目录深度 | `SKILL_BUNDLE_MAX_PATH_LENGTH` / `MAX_DEPTH` | `240` 字符 / `6` 层 |
   - Zip 解压使用纯流式增量读取（逐 entry 累加实际解压字节，达到 10 MiB 或文件数 > 100 立即中止，绝不信任 Zip Header 中可伪造的 `uncompressedSize`）。
   - Zip 规范化处理：若 Zip 所有条目共享唯一的顶层包装目录且其下直接包含 `SKILL.md`（例如 macOS Finder 压缩目录生成的 `my-skill/SKILL.md`），自动剥离该单一顶层目录前缀（跳过 `__MACOSX/` 与 `.DS_Store`）。
2. **路径安全校验（`normalizeBundleFilePath`）**：
   - 拒绝空路径、前导 `/` 或 `\`、Windows 盘符（`C:...`）、任何反斜杠 `\`；
   - 拒绝 `.` 或 `..` 路径段、尾随 `/`、连续 `//`；
   - 拒绝 NUL (`\0`) 及全部 ASCII 控制字符（`0x00–0x1F`, `0x7F`）；
   - 拒绝路径段尾随空格或尾随 `.`、拒绝 Windows 非法字符（`: * ? " < > |`）、拒绝 Windows 保留设备名（`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`）；
   - 拒绝保留系统/元数据路径：`.tboat-managed.json`, `.tboat-skill.json`, `SKILL.md.disabled`, `.git/**`, `node_modules/**`, `__MACOSX/**`；
   - 校验**大小写不敏感路径唯一性**及**文件-目录前缀冲突**（如 `README` 与 `README/notes.md` 或 `docs.md` 与 `DOCS.MD/a.md`，防止 macOS/Windows 文件系统覆盖与 `EISDIR`/`ENOTDIR` 异常）。
3. **软链接与特殊文件拒绝**：
   - Zip 解析器检查 Unix external attributes：`((externalAttr >>> 16) & 0o170000) === 0o120000` 直接拒绝（`422 bundle_symlink_forbidden`）；
   - 仅允许常规文件权限 `0o644` (420) 或 `0o755` (493)。
4. **扩展名白名单 + 显式黑名单 + 文件内容魔数校验**：
   - **文本/文档/模板/配置白名单**：`.md`, `.mdx`, `.txt`, `.json`, `.jsonc`, `.yaml`, `.yml`, `.toml`, `.ini`, `.cfg`, `.conf`, `.xml`, `.csv`, `.tsv`, `.sql`, `.graphql`, `.gql`, `.html`, `.htm`, `.css`, `.scss`, `.svg`, `.jinja`, `.jinja2`, `.j2`, `.hbs`, `.mustache`, `.ejs`, `.tmpl`, `.tpl`, `.gitignore`, `.skillignore`（以及无扩展名固定白名单：`Makefile`, `Dockerfile`, `LICENSE`, `README`, `NOTICE`）。
   - **脚本/代码白名单（均标记为脚本）**：`.sh`, `.bash`, `.zsh`, `.fish`, `.ps1`, `.psm1`, `.bat`, `.cmd`, `.py`, `.pyw`, `.js`, `.mjs`, `.cjs`, `.ts`, `.mts`, `.cts`, `.jsx`, `.tsx`, `.rb`, `.pl`, `.php`, `.lua`, `.go`, `.rs`, `.awk`, `.sed`, `.jq`；以及位于 `scripts/` 或 `bin/` 下的无扩展名 UTF-8 文件（需以 `#!` Shebang 开头）。
   - **安全静态二进制资源白名单（强制 `mode: 0o644`、`isExecutable: false`）**：`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.ico`, `.pdf`, `.woff`, `.woff2`, `.ttf`, `.otf`。
   - **显式禁止黑名单**：`.exe`, `.dll`, `.so`, `.dylib`, `.bin`, `.elf`, `.dmg`, `.pkg`, `.msi`, `.app`, `.deb`, `.rpm`, `.jar`, `.class`, `.pyc`, `.pyo`, `.wasm`, `.zip`, `.tar`, `.gz`, `.tgz`, `.7z`, `.rar`, `.pem`, `.key`, `.p12`, `.pfx`, `.jks`, `.kdbx`。
   - **魔数与 UTF-8 校验**：
     - 拦截二进制可执行头：ELF (`7F 45 4C 46`)、Mach-O (`FE ED FA CE` / `FE ED FA CF` / `CE FA ED FE` / `CF FA ED FE` / `CA FE BA BE`)、Windows PE (`4D 5A` + PE header)；
     - 所有文本与脚本文件必须为合法 UTF-8 且不含 NUL (`0x00`) 字节。
5. **根 `SKILL.md` 强制门禁**：
   - 必须包含精确路径 `'SKILL.md'`，通过现有 `runStructureGate`（名称/说明/最小长度 60 字符/一级标题或 frontmatter/可操作章节）。
6. **全量多文件敏感信息与高危命令扫描**：
   - **Markdown 文档**（根 `SKILL.md`、嵌入式 `*/SKILL.md`、`.md`/`.mdx`）：走 `sanitizeKnowledgeText(text, { allowedEmailDomains, mode: 'markdown' })`（L0 密钥/注入/隐藏 Unicode 强拦截 + L1 PII 泛化；评估防御性上下文后缀前先剥离行尾内联代码注释 `# ...` / `// ...` / `/* ...`，杜绝注释伪装绕过）；若某文件 L1 泛化发生内容改写，重新计算该文件 `sha256`、`size` 及整包 `bundleHash` 并写入清洗后的 Blob。
   - **脚本 / 代码 / 结构化文本**（`.sh`, `.py`, `.ts`, `.json`, `.yaml` 等）：走 **L0 `scanKnowledgeSecrets(text, { mode: 'script' })`**（禁用所有 Markdown 防御性上下文豁免，对密钥、Token、私钥、Prompt Injection、Trojan Source 隐形 Unicode 无条件强拦截，返回 `422 secret_scan_failed` 并携带精确 `filePath` + `line`）；**不做** L1 泛化改写，避免意外破坏脚本代码语义或破坏代码内合法字符串。
   - **高危命令检测（L2）**：对根 `SKILL.md` 与嵌入式子 `SKILL.md` 运行 `detectHighRiskSkillContent(text, { mode: 'markdown' })`，对所有脚本文件运行 `detectHighRiskSkillContent(text, { mode: 'script' })`（脚本禁用防御性豁免），任一文件命中即归入 `reviewReasons`（附带文件名），阻断直发并强制走审核队列。

---

## 5. Connector 与 Agent 同步架构

### 5.1 目录级原子同步算法（`apps/connector/src/sync/skill-sync.ts`）

对每个 `AgentSkillDirectoryTarget`（`primary`, `team`, `tboat-codex`, `tboat-agy`, `shared-codex`, `shared-agy`, 以及可选 `claude`/其他自定义目标）中的每个适用 `entry`：

> **Connector 兼容性约束**：
> - `entryAppliesToTarget(entry, target)` 必须同时检查 `entry.targetAgents` **与** `entry.dependencyTargetAgents`（命中其一即同步到该 Agent 目标目录），确保跨 Skill 依赖能随父 Skill 落盘至对应 Agent 运行时。
> - `SkillSyncApiClient` 接口上新增的 Bundle/Blob/验签方法（`getSkillBundle?`, `downloadSkillBlob?`, `downloadSkillBlobsBatch?`, `getSkillSigningKeys?`）均定义为**可选方法**，保证既有 Connector 单测中的最小 Mock（仅实现 `getSkillsManifest` 与 `getSkillContent`）零破坏继续运行。

1. **Manifest 签名校验**：在遍历目标前先验证 `manifest.signature`（见第 6.2 节）。验签失败直接终止整次同步并报错，绝不向磁盘写入任何文件。
2. **确定有效文件视图**：
   - 若 `entry.files` 存在（Bundle 模式），取 `entry.files`；若本地目标设置了 `target.docsOnly === true` 且服务端未过滤，则本地调用 `filterDocsOnlyBundleFiles(entry.files)` 计算目标有效文件列表与有效 `bundleHash`；
   - 若 `entry.files` 不存在（旧服务端回退），走原单文件 `getSkillContent` 逻辑。
3. **归属校验与本地编辑保护**：
   - 读取 `<skillDir>/.tboat-managed.json`（兼容无 `managedFiles` 的旧格式，视作仅托管 `['SKILL.md']`）；
   - 保留既有跨团队/跨服务器/无元数据目录跳过逻辑；
   - **逐文件本地编辑检查**：遍历 `existingMeta.managedFiles`，逐个核对磁盘文件的真实 SHA-256 与记录的 `diskSha256`（对旧单文件即 `nativeContentHash ?? contentHash`）。若任意一个托管文件被用户本地修改，记录 `summary.skippedUnmanaged`（`'Managed Skill was edited locally'`）并跳过覆盖；
   - **Unchanged 判定**：当 `version`、`bundleHash`、`docsOnly`、`scope`、`departmentId`、`name`、`description`、`enforcementMode`、`targetAgents`、`nativeMirror` 全部一致，且每个托管文件存在、SHA-256 一致、POSIX 下权限位一致时，直接归入 `summary.unchanged`。
4. **AGY KV-Cache 保护闸门（保持零退化）**：
   - 完整保留 `canFlushAgySkills`、`deferredAgy`、`urgentSyncAt`、`isContentRollback`（扩展跟踪 `previousBundleHashes`）；
   - 常规多文件更新在 AGY 活跃窗口（5 分钟内）延后刷盘；
   - 紧急撤回、停用、回滚、以及**策略收紧切换为 `docsOnly === true`**（需立即移除节点已有脚本）均视为紧急变更，绕过延后窗口立即刷盘。
5. **同文件系统 Staging 目录组装 + 本地复用**：
   - 在目标根目录 `target.dir` 下创建临时目录：
     `stagingDir = path.join(target.dir, '.' + entry.slug + '.staging.' + process.pid + '.' + randomHex(6))`
     （保证与 `skillDir` 位于同一挂载点，确保 `rename` 原子性）。
   - 对每个 `file` in `effectiveFiles`：
     - 再次执行 `normalizeBundleFilePath(file.path)`（纵深防御，不轻信服务端路径）；
     - **本地复用顺序**：
       1. 若旧 `skillDir/<path>` 属于 `existingMeta.managedFiles` 且其记录的原始服务端 `sha256 === file.sha256`，且（非 `nativeMirror` 根 `SKILL.md`）当前磁盘字节实测 SHA-256 === `file.sha256`，直接复用该字节；
       2. 否则检查本地内容寻址 Blob 缓存 `~/.tboat/cache/skill-blobs/<sha256>`，读取并实测 SHA-256 匹配则复用；
       3. 仍缺失则加入待下载队列；
     - 对缺失哈希：小文件走 `downloadSkillBlobsBatch(entry.skillId, hashes)`，大文件走 `downloadSkillBlob(entry.skillId, sha256)`；每份下载字节强制校验 `computeSha256Hex(buf) === file.sha256`，写入本地 Blob 缓存（原子写，受 LRU/上限 100 MiB 控制）；
     - 落盘至 `stagingDir/<path>`：
       - **仅当 `file.path === 'SKILL.md'` 且 `nativeMirror === true` 时**，调用 `nativeSkillContent(entry, utf8Text, description)` 改写根 `SKILL.md` 的 YAML frontmatter，记录 `diskSha256 = computeSha256Hex(writtenText)` 与 `sha256 = file.sha256`；
       - **所有其他文件**（`sub/*/SKILL.md`、`scripts/*`、`references/*`、图片/PDF 等）**逐字节原样写入**，不做任何编码或换行改写；
     - **权限恢复**：POSIX 平台（`process.platform !== 'win32'`）执行 `chmod(stagedFile, file.isExecutable || file.mode === 0o755 ? 0o755 : 0o644)`；Windows 平台忽略 `chmod`。
   - **整包完整性核验**：基于实际收集/验证的原始文件元数据计算 `computeBundleHash(verifiedRawFiles)`，必须与 `effectiveBundleHash` 完全一致；不一致则删除 `stagingDir` 并报错，原 `skillDir` 毫发无损。
6. **保留用户自建的非托管文件**：
   - 若旧 `skillDir` 存在，使用 `lstat` 递归扫描 `skillDir`（不跟随软链接离开目录），识别所有 **不在** `existingMeta.managedFiles`、且不是 `.tboat-managed.json` / `SKILL.md.disabled` 的用户文件或软链接；
   - 若某用户非托管文件路径与新 Bundle 中的任一文件路径冲突，**拒绝静默覆盖**：清理 `stagingDir`，记录 `summary.skippedUnmanaged`（`'Unmanaged user file collides with incoming bundle file: <path>'`），保留原目录不变；
   - 无冲突时，将用户非托管文件/软链接原样复制到 `stagingDir/<relPath>`（保持原有权限位），确保目录原子切换后用户文件完整保留。
7. **写入扩展 `.tboat-managed.json` 并原子切换目录**：
   - 将更新后的 `TboatManagedSkillMeta` 写入 `stagingDir/.tboat-managed.json`：
     ```ts
     export interface TboatManagedFileRecord {
       path: string;
       sha256: string;       // 服务端原始文件 SHA-256
       diskSha256: string;   // 本地磁盘实际字节 SHA-256（仅 nativeMirror 根 SKILL.md 可能与 sha256 不同）
       size: number;
       mode: 420 | 493;
       isExecutable: boolean;
     }
     ```
   - 原子目录切换：
     - 目标不存在：`rename(stagingDir, skillDir)`；
     - 目标已存在：`rename(skillDir, backupDir)` -> `rename(stagingDir, skillDir)` -> `rm(backupDir, { recursive: true, force: true })`；
     - 若第二步失败，立即执行 `rename(backupDir, skillDir)` 回滚并清理 `stagingDir`；
     - Windows 平台对 `EPERM` / `EBUSY` 增加最多 3 次短退避重试（50ms / 100ms / 200ms）。
   - 启动/同步结束后清理残留的超时 `.*.staging.*` / `.*.bak.*` 临时目录。

### 5.2 多文件安全停用与撤回（`disableManagedSkill`）

- **个人/部门受限 Skill 撤回**（`!isTeamWideSkill(meta)`，例如退出登录或离开部门）：
  - 遍历 `meta.managedFiles`，逐个核对磁盘 SHA-256 是否与 `diskSha256` 一致；
  - 仅删除未被用户修改的托管文件（若存在用户编辑的文件或目录内非托管文件，完整保留）；
  - 删除 `.tboat-managed.json`，自底向上 `rmdir` 仅移除空子目录。
- **团队共用 Skill 停用/归档**：
  - 将根 `SKILL.md` 重命名为 `SKILL.md.disabled`（同原逻辑不覆盖已有 `.disabled`）；
  - 对所有未修改的托管脚本/可执行文件在 POSIX 下剥离执行位 `chmod(file, 0o644)`（防止停用 Skill 的脚本继续被直接执行）；
  - 更新 `.tboat-managed.json` 的 `status: 'disabled'` 与 `disabledAt`。

### 5.3 Agent 兼容性与 `AGENTS.md` 托管块

- **目录型 Agent**：
  - **Antigravity**：`<agyGeminiDir>/config/skills/<slug>/`（受 AGY 活跃窗口保护），原生读取根 `SKILL.md` 并可通过相对路径调用同目录 `sub/`、`scripts/`、`references/`。
  - **Codex**：`<codexHomeDir>/skills/<slug>/`，原生发现完整技能目录树。
  - **Claude Code**（及 Cursor / OpenCode / Copilot / Kimi / Kiro / Hermes 等）：当配置对应 `AgentSkillDirectoryTarget`（如 `filterAgent: 'claude'`）时，同样落盘完整目录树。
- **`AGENTS.md` 托管块（`renderAgentsMdManagedBlock`）**：
  - 保持 `<!-- TBOAT:MANDATORY_SKILLS:BEGIN -->` 与 `<!-- TBOAT:MANDATORY_SKILLS:END -->` 边界标记及非破坏性更新逻辑；
  - 对单文件必用 Skill 保持原有单行紧凑格式；
  - 对多文件必用 Skill，在条目下方追加简洁缩进元信息（每类最多列 5 项，超出显示 `(+N more)`，控制 Prompt 体积）：
    ```markdown
    - **Release Orchestrator** (`release-orchestrator` v3, agents: codex, antigravity): End-to-end release workflow — `/path/to/skills/release-orchestrator/SKILL.md`
      - Bundle dir: `/path/to/skills/release-orchestrator` (8 files)
      - Sub-skills: `sub/changelog/SKILL.md`, `sub/tag/SKILL.md`
      - Scripts: `scripts/verify-release.sh`, `scripts/bump-version.py`
      - Requires: `git-conventions`, `deploy-helper`
    ```
  - 当 `effectiveDocsOnly === true` 时，`Scripts:` 行自动省略并标注 `(docs-only mode)`。

---

## 6. 脚本安全与治理（Script Security & Governance）

### 6.1 脚本检测与强制审核流集成

- **脚本判定（`isScriptBundleFile`）**：满足以下任一条件即标记 `isScript = true`，汇总为版本的 `containsScripts: boolean` 与 `scriptCount: number`：
  1. `mode === 0o755` 或 `isExecutable === true`；
  2. 路径位于 `scripts/` 或 `bin/` 目录下（包括嵌入式子 Skill 的 `*/scripts/`、`*/bin/`）；
  3. 扩展名命中 `SKILL_BUNDLE_SCRIPT_EXTENSIONS`；
  4. 文本文件首行以 `#!` Shebang 开头。
- **接入现有 TBoat 审核模型（`apps/server/src/services/skill-drafts.ts:computeSkillReviewReasons`）**：
  - 扩展 `SkillReviewPolicyInput`：增加 `containsScripts: boolean`、`scriptCount: number`、`requireAdminReviewForScriptSkills: boolean`；
  - 当 `containsScripts && requireAdminReviewForScriptSkills`（团队默认 `true`）时，向 `reviewReasons` 推入 `'contains_scripts'`；
  - **强制两步审核语义**：与现有高危内容（`detectHighRiskSkillContent`）一致，`'contains_scripts'` **不属于** `POLICY_ONLY_REVIEW_REASONS` —— 这意味着：
    - 普通 `member` 无法直接发布含脚本 Skill，提交后自动落入 `status = 'draft'` 审核队列；
    - 即使 `admin`/`owner` 勾选 `publishImmediately: true`，也会被阻断（返回 `403 direct_publish_requires_review`）或强制先创建草稿，审核人在详情页查看多文件 Diff 与脚本列表后再调用 `POST /api/v1/skills/:id/versions/:version/publish` 明确批准；
  - **可选双人复核（Four-Eyes）**：当 `TeamSettings.requireSeparateScriptReviewer === true` 时，审批人 `auth.user.id` 不能等于草稿提交人 `source.createdByUserId`（若团队活跃管理员/所有者人数 <= 1，则在审计日志中记录 `singleAdminFallback: true` 并允许放行，避免单管理员小团队死锁）；
  - **审计留痕**：`skill.version_published` / `skill.draft_created` 审计日志 `metadata` 记录 `{ containsScripts, scriptCount, bundleHash, scriptFiles: [{ path, sha256, mode }], selfReviewed }`。

### 6.2 服务端 Bundle Manifest 签名（Ed25519）与 Connector 验签

#### 为什么选用 Ed25519（而非共享 HMAC-SHA256）
- TBoat Connector 运行在员工终端上，绝不可持有服务端 `COOKIE_SECRET`；
- Node.js >= 22 原生内置 `Ed25519`（`crypto.generateKeyPairSync('ed25519')`, `crypto.sign(null, ...)`, `crypto.verify(null, ...)`），零第三方依赖、签名仅 64 字节、验签极快；
- 私钥严守在服务端，终端只持有公钥；单个终端被攻破也无法伪造任意签名 Manifest 或污染本地缓存。

#### 密钥管理与分发（`apps/server/src/lib/crypto.ts` + `apps/server/src/services/skill-signing.ts`）
1. **生产环境优先使用环境变量**：`TBOAT_SKILL_SIGNING_PRIVATE_KEY_PEM`（PKCS#8 PEM，可选配 `TBOAT_SKILL_SIGNING_KEY_ID`，默认取 SPKI 公钥 DER 的 SHA-256 前 16 位 hex）。
2. **零配置 OSS 自动初始化**：若未提供环境变量，服务端首次启动时在 `buildServer()` 中生成 Ed25519 密钥对，使用基于 `config.cookieSecret` 通过 `HKDF-SHA256('tboat-skill-signing-key-v1')` 派生的 32 字节密钥进行 **AES-256-GCM 加密**，持久化到 `server_state` 表（`skill_signing_key_id`, `skill_signing_public_key_pem`, `skill_signing_private_key_enc`, `skill_signing_retired_public_keys`）。运行期私钥仅驻留在 `ctx.skillSigning` 内存中，租户请求绝不读取私钥表字段。
3. **公钥分发与轮换**：
   - `GET /api/v1/server-info` 返回 `skillSigningKeys: SkillSigningPublicKey[]`；
   - `POST /api/v1/connector/register` 与 `POST /api/v1/teams/:teamId/nodes/auto-connect` 返回 `skillSigningPublicKeys`，Connector 持久化钉扎到 `~/.tboat/connector.json`；
   - `GET /api/v1/connector/skills/signing-keys`（Bearer `nodeToken` 鉴权）供 Connector 在遇到新 `keyId` 时热刷新轮换公钥（保留旧公钥于 `retired` 列表实现无中断滚动轮换）。
4. **规范化签名载荷与防碰撞 JSON 帧（`@tboat/protocol` 共享）**：
   - **Key ID 确定性推导**：`computeSigningKeyIdFromSpkiDer(spkiDer)` / `computeSigningKeyIdFromPublicKeyPem(pem)` 统一以 `sha256Hex(spkiDer).slice(0, 16)` 作为标准 `keyId`，Server 与 Connector 共享同一算法校验 `keyId` 与公钥绑定。
   - **Manifest 级签名**（`manifest.signature`）：签名对象为 `buildSkillManifestSigningPayload(manifest)`（前缀 `tboat-skill-manifest-sig-v2\n` + 固定键序、数组确定性排序的规范化 JSON 载荷），覆盖 `teamId`、`manifestHash`、`docsOnly`、`generatedAt` 以及每条 Skill 的**全部安全相关字段**（`skillId`, `slug`, `name`, `description`, `scope`, `departmentId`, `version`, `contentHash`, `bundleHash`, `fileCount`, `totalSize`, `containsScripts`, `scriptCount`, `effectiveDocsOnly`, `status`, `enforcementMode`, `targetAgents`, `dependencyTargetAgents`, `requires`, `subSkills`, `missingDependencies`, `urgent`, `urgentSyncAt`, `files`（含 `path`, `sha256`, `size`, `mode`, `isExecutable`, `isScript`））。JSON 转义帧彻底杜绝字段中含换行/`\0` 时的帧碰撞或注入。
   - **单 Bundle 级签名**（`entry.bundleSignature` / `SkillBundlePayload.signature`）：签名对象为 `buildSkillBundleSigningPayload({ teamId, skillId, slug, version, bundleHash, effectiveDocsOnly })`（前缀 `tboat-skill-bundle-sig-v2\n` + 规范化 JSON）。
   - **`manifestHash` 稳定性硬约束**：`getNodeSkillManifest` 计算 `manifestHash` 时**必须排除**易变/每次请求变化字段（`updatedAt`、`bundleSignature`（内含每次生成的 `signedAt`）以及顶层 `generatedAt` / `signature`），仅对节点级 `docsOnly` 与每条有效 Skill 的稳定语义字段（`skillId`, `slug`, `name`, `description`, `scope`, `departmentId`, `enforcementMode`, `targetAgents`, `dependencyTargetAgents`, `status`, `version`, `contentHash`, `bundleHash`, `files`, `effectiveDocsOnly`, `requires`, `subSkills`, `missingDependencies`, `urgent`, `urgentSyncAt`, `domains`, `tags`, `actions`）求 SHA-256。否则 `POST /api/v1/connector/heartbeat` 每次轮询都会检测到 `expectedSkillManifestHash` 漂移并陷入死循环同步。
5. **Connector 验签与密钥轮换连续性校验（`validateSigningKeyRotation`）**：
   - **密钥轮换连续性硬约束**：当本地已钉扎旧公钥列表（`pinnedKeys.length > 0`）且遇到未知 `keyId` 触发刷新 `/api/v1/connector/skills/signing-keys` 时，必须调用 `@tboat/protocol` 的 `validateSigningKeyRotation(pinnedKeys, fetchedKeys)`：
     1. 校验每个拉取公钥均为合法 Ed25519 SPKI PEM 且 `keyId === computeSigningKeyIdFromPublicKeyPem(publicKeyPem)`（防止伪造 `keyId`）；
     2. 禁止覆盖已有 `keyId` 对应的 `publicKeyPem`；
     3. 拉取结果必须与本地 `pinnedKeys` **至少存在一个 `(keyId, publicKeyPem)` 完全重合项**（由服务端保留退役公钥保障平滑过渡）；零重合时直接拒绝覆盖本地信任锚，防止 MITM 注入新密钥接管签名验证。
   - 默认模式 `'if_signed'`：
     - 若 `manifest.signature` 存在：必须用通过校验的本地钉扎公钥执行 Ed25519 验签；**任何验签失败或轮换连续性失败立即中止整次同步**并上报错误日志；
     - 若 `manifest.signature` 不存在（旧版服务端）：记录一次性兼容警告并继续同步；
   - 严格模式（`ConnectorConfig.requireSignedManifests === true` 或环境变量 `TBOAT_REQUIRE_SIGNED_MANIFESTS=true`）：无签名也直接拒绝同步。

### 6.3 Docs-Only 同步策略（四级管控）

支持在 **Team -> Department -> Node -> Connector Target** 四级配置 `SkillSyncPolicyMode`（`'inherit' | 'full' | 'docs_only'`，Team 级为 `'full' | 'docs_only'`）：

| 层级 | 存储位置 | 默认值 | 修改权限 | 生效规则 |
| --- | --- | --- | --- | --- |
| **1. Team** | `teams.settings.skillSyncMode` | `'full'` | Team Admin / Owner | 团队默认基线策略 |
| **2. Department** | `departments.skill_sync_mode` | `'inherit'` | Team Admin / Owner | 对归属该部门的 Skill 覆盖 Team 策略（为 `'inherit'` 时继承 Team） |
| **3. Node** | `nodes.skill_sync_mode` | `'inherit'` | Team Admin / Owner（`PATCH /api/v1/teams/:teamId/nodes/:nodeId`） | 针对单节点（如共享 CI `team_headless` 节点或外包终端）覆盖上层策略；`'docs_only'` 强制整机所有 Skill 仅同步文档 |
| **4. Connector Target** | `AgentSkillDirectoryTarget.docsOnly` / `ConnectorConfig.docsOnlyTargets` | `false` | 本地节点管理员/配置 | **只紧不松**：仅可将 `'full'` 进一步收紧为 `'docs_only'`，绝不能突破服务端 `'docs_only'` 限制 |

**服务端裁剪与二次拦截**：
1. 对某节点构建 Manifest 时，逐个 Skill 计算最终布尔值 `effectiveDocsOnly`：
   ```ts
   const baseSkillMode =
     deptSkillSyncMode && deptSkillSyncMode !== 'inherit'
       ? deptSkillSyncMode
       : teamSettings.skillSyncMode;
   const effectiveMode =
     node.skillSyncMode !== 'inherit' ? node.skillSyncMode : baseSkillMode;
   const effectiveDocsOnly = effectiveMode === 'docs_only';
   ```
2. 当 `effectiveDocsOnly === true` 时：
   - 服务端调用 `@tboat/protocol` 的 `filterDocsOnlyBundleFiles(files)` 剥离所有脚本与可执行文件（`isScriptBundleFile(f) === true`）；
   - 重算有效 `bundleHash`、`fileCount`、`totalSize`，返回 `containsScripts: false`、`scriptCount: 0`、`effectiveDocsOnly: true`；
   - 因 `manifestHash` 纳入了有效 `files`、`bundleHash` 与 `effectiveDocsOnly`，策略变化会立刻改变 `manifestHash`；
   - 当管理员将 Team/Department/Node 策略收紧为 `'docs_only'` 时，服务端调用 `tboat_notify_knowledge(..., is_urgent = TRUE)`，触发节点立即同步并从磁盘原子移除旧脚本（绕过 AGY 活跃窗口延迟）。
3. **下载端二次鉴权**：`GET /api/v1/connector/skills/:id/blobs/:sha256` 与 `POST /api/v1/connector/skills/:id/blobs/batch` 仅允许下载位于该节点当前**有效（过滤后）文件集合**中的 `sha256`。即便恶意客户端伪造请求直接拉取被剥离脚本的 `sha256`，服务端返回 `403` (`script_blob_blocked_by_policy`)。

### 6.4 多文件版本 Diff

- **服务端接口**：`GET /api/v1/skills/:id/diff?from=<vA>&to=<vB>&teamId=<teamId>`
  - 默认 `to = skill.currentVersion`，`from = skill.publishedVersion ?? (to > 1 ? to - 1 : 0)`；
  - 复用 `apps/server/src/lib/text-diff.ts`（扩展可配置 `maxLines = 400` 的行级 LCS Diff）与 `@tboat/protocol` 的 `diffSkillBundleFiles`；
  - 对每个文件返回：`status`（`added` / `removed` / `modified` / `unchanged`）、`isScript`、`isBinary`、`isSubSkill`、`oldSha256` / `newSha256`、`oldSize` / `newSize`、`oldMode` / `newMode`、`modeChanged`；
  - 对新增/修改/删除的文本与脚本文件（`!isBinary`）计算行级 `unifiedDiff`（单文件最多返回 400 行 Diff，超长标记 `truncated: true`）；二进制文件仅返回体积与哈希变化；
  - 汇总 `scriptsChanged: boolean`（任一脚本文件发生增/删/改/权限变更为 `true`），驱动 Admin UI 与 Desktop 审核界面高亮安全警示。

---

## 7. 精确 DB Schema、HTTP API、Worker 文件归属与验证计划

### 7.1 PostgreSQL Schema 与 RLS 变更

#### 7.1.1 新增与修改 DDL（`apps/server/src/db/index.ts` `SCHEMA_STATEMENTS` + `schema.ts`）

```sql
-- 1. 团队隔离的内容寻址 Blob 存储表
CREATE TABLE IF NOT EXISTS skill_blobs (
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  mime_type TEXT,
  is_text BOOLEAN NOT NULL DEFAULT TRUE,
  content BYTEA NOT NULL,
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (team_id, sha256)
);
CREATE INDEX IF NOT EXISTS skill_blobs_team_created_idx
  ON skill_blobs(team_id, created_at);

-- 2. Skill 版本文件映射表（保障 Blob 引用完整性与按哈希查询）
CREATE TABLE IF NOT EXISTS skill_version_files (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  skill_version_id TEXT NOT NULL REFERENCES skill_versions(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  mode INTEGER NOT NULL DEFAULT 420,
  is_executable BOOLEAN NOT NULL DEFAULT FALSE,
  is_script BOOLEAN NOT NULL DEFAULT FALSE,
  mime_type TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (team_id, sha256) REFERENCES skill_blobs(team_id, sha256) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX IF NOT EXISTS skill_version_files_ver_path_uidx
  ON skill_version_files(skill_version_id, path);
CREATE INDEX IF NOT EXISTS skill_version_files_team_sha_idx
  ON skill_version_files(team_id, sha256);

-- 3. 扩展 skill_versions（全部幂等 ADD COLUMN，存量行保持 NULL/默认值零中断）
ALTER TABLE skill_versions ADD COLUMN IF NOT EXISTS bundle_hash TEXT;
ALTER TABLE skill_versions ADD COLUMN IF NOT EXISTS bundle_files JSONB;
ALTER TABLE skill_versions ADD COLUMN IF NOT EXISTS file_count INTEGER NOT NULL DEFAULT 1;
ALTER TABLE skill_versions ADD COLUMN IF NOT EXISTS total_size_bytes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE skill_versions ADD COLUMN IF NOT EXISTS contains_scripts BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE skill_versions ADD COLUMN IF NOT EXISTS script_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE skill_versions ADD COLUMN IF NOT EXISTS sub_skills JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE skill_versions ADD COLUMN IF NOT EXISTS requires JSONB NOT NULL DEFAULT '[]'::jsonb;

-- 4. 扩展 skills（镜像当前已发布版本的 Bundle 摘要）
ALTER TABLE skills ADD COLUMN IF NOT EXISTS bundle_hash TEXT;
ALTER TABLE skills ADD COLUMN IF NOT EXISTS file_count INTEGER NOT NULL DEFAULT 1;
ALTER TABLE skills ADD COLUMN IF NOT EXISTS total_size_bytes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE skills ADD COLUMN IF NOT EXISTS contains_scripts BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE skills ADD COLUMN IF NOT EXISTS script_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE skills ADD COLUMN IF NOT EXISTS sub_skills JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE skills ADD COLUMN IF NOT EXISTS requires JSONB NOT NULL DEFAULT '[]'::jsonb;

-- 5. 扩展 departments 与 nodes 支持 Docs-Only 同步策略
ALTER TABLE departments ADD COLUMN IF NOT EXISTS skill_sync_mode TEXT NOT NULL DEFAULT 'inherit';
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS skill_sync_mode TEXT NOT NULL DEFAULT 'inherit';

-- 6. 扩展 server_state 持久化 Ed25519 签名密钥对（控制面单例表，不入租户 RLS）
ALTER TABLE server_state ADD COLUMN IF NOT EXISTS skill_signing_key_id TEXT;
ALTER TABLE server_state ADD COLUMN IF NOT EXISTS skill_signing_public_key_pem TEXT;
ALTER TABLE server_state ADD COLUMN IF NOT EXISTS skill_signing_private_key_enc TEXT;
ALTER TABLE server_state ADD COLUMN IF NOT EXISTS skill_signing_retired_public_keys JSONB NOT NULL DEFAULT '[]'::jsonb;
```

#### 7.1.2 RLS 与触发器同步更新
- `apps/server/src/db/rls.ts`：在 `TEAM_ID_RLS_TABLES` 中新增 `'skill_blobs'` 与 `'skill_version_files'`（与 `skills` / `skill_versions` / `skill_usages` 一致，启用 fail-closed 租户隔离）。
- `apps/server/src/db/index.ts`：
  - 更新 `tboat_knowledge_changed()` 与 `knowledge_skills` 触发器，在 `skills` 的 `UPDATE OF` 列中补充 `bundle_hash, contains_scripts`。
  - 当 `PATCH /api/v1/teams/:teamId/settings`、`PATCH /api/v1/departments/:id`、`PATCH /api/v1/teams/:teamId/nodes/:nodeId` 变更 `skillSyncMode` 时，主动触发 `tboat_notify_knowledge`（切至 `'docs_only'` 时 `is_urgent = TRUE`）。

---

### 7.2 HTTP API 契约汇总

#### A. Blob 管理与 Bundle 上传/查看（用户鉴权或节点鉴权）

| 方法与路径 | 鉴权 | 请求体 / 查询参数 | 响应结构 | 说明 |
| --- | --- | --- | --- | --- |
| `POST /api/v1/skills/blobs/check` | User (member+) | `{ teamId?, hashes: Sha256Hex[] }`（最多 200 个） | `{ existing: string[], missing: string[] }` | 团队内查重，支持增量上传 |
| `PUT /api/v1/skills/blobs/:sha256` | User (member+) | `?teamId=...`，Raw `application/octet-stream`（<= 2 MiB）或 JSON `{ contentBase64, mimeType? }` | `200/201 { sha256, size, isText, mimeType, created: boolean }` | 校验 SHA-256 与魔数后写入 `skill_blobs` |
| `POST /api/v1/skills/bundles/upload-zip` | User (member+) | `?teamId=...&slug=...&name=...&description=...&departmentId=...&enforcementMode=...&publishImmediately=...`，Body 为 Raw `application/zip`（<= 8 MiB，route `bodyLimit: 16 MiB`）或 JSON `{ zipBase64, ...metadata }` | `201 { skill, version }` 或 `422` 校验/扫描错误 | 解压（防 Zip Bomb/软链接）、校验、扫描、落库并创建版本 |
| `POST /api/v1/skills/bundles/inspect-zip` | User (member+) | Raw `application/zip` 或 `{ zipBase64 }` | `200 { files: SkillBundleFile[], fileContents: Record<string, string>, binaryContentsBase64?: Record<string, string>, bundleHash, containsScripts, scriptCount, subSkills, requires, validation }` | Admin UI 上传 Zip 预览与编辑（不落库；同时保留静态二进制资源的 Base64 预览/重提交能力） |
| `POST /api/v1/skills` *(扩展现有)* | User (member+) | 原 `CreateSkillRequest` + 可选 `bundleFiles?: SkillBundleFileInput[]`, `bundleHash?`, `requires?`, `changeSummary?` | `201 { skill, version }` / `403 direct_publish_requires_review` / `422` | 兼容单文件与多文件（支持 `sha256` 引用或内联文本/Base64），保留版本变更说明 |
| `GET /api/v1/skills/:id/versions/:version/files` | User | `?teamId=...&manage=1` | `{ skillId, version, bundleHash, fileCount, totalSize, containsScripts, scriptCount, subSkills, requires, files: SkillBundleFile[] }` | 查看指定版本文件清单 |
| `GET /api/v1/skills/:id/versions/:version/files/*` | User | `?teamId=...&manage=1&raw=1` | 默认 JSON `{ path, sha256, size, mode, isExecutable, mimeType, isBinary, contentText?, contentBase64? }`；`raw=1` 返回原字节 | 读取指定版本单文件内容（用于 Admin/Desktop 预览） |
| `GET /api/v1/skills/:id/diff` | User | `?from=<vA>&to=<vB>&teamId=...&manage=1` | `SkillBundleDiffResponse` | 多文件增删改 + 行级 Diff + `scriptsChanged` |

> **Fastify 5 二进制 Body 解析说明（`apps/server/src/app.ts`）**：当前 `apps/server/src/app.ts` 未注册二进制 Content-Type 解析器，Fastify 5 收到 `application/octet-stream` 或 `application/zip` 会直接返回 `415 Unsupported Media Type`。`server` Worker **必须**在 `app.ts` 中显式注册：
> - `app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) => done(null, body))`
> - `app.addContentTypeParser('application/zip', { parseAs: 'buffer' }, (_req, body, done) => done(null, body))`
> 并为 Bundle 上传路由配置 `config` / `bodyLimit: 16 * 1024 * 1024`。

#### B. Connector 同步与 CLI 发布接口（`Bearer <nodeToken>`）

| 方法与路径 | 请求 / 查询 | 响应结构 | 说明 |
| --- | --- | --- | --- |
| `GET /api/v1/connector/skills/signing-keys` | 无 | `{ keys: SkillSigningPublicKey[] }` | 获取当前与过渡期 Ed25519 公钥 |
| `GET /api/v1/connector/skills/manifest` *(扩展现有)* | 无 | `SkillManifestResponse`（新增 `docsOnly`, `signature`, 每项新增 `bundleHash`, `files`, `fileCount`, `totalSize`, `containsScripts`, `scriptCount`, `subSkills`, `requires`, `effectiveDocsOnly`, `dependencyTargetAgents`, `missingDependencies`, `bundleSignature`） | 含服务端依赖展开、Docs-Only 裁剪与 Ed25519 签名 |
| `GET /api/v1/connector/skills/:id/bundle` | `?version=<n>` | `SkillBundlePayload` | 获取指定 Skill 完整 Bundle 元数据与根 `SKILL.md` |
| `GET /api/v1/connector/skills/:id/blobs/:sha256` | `?version=<n>` | Raw `application/octet-stream`，Header 含 `ETag`, `X-Content-SHA256`, `Cache-Control: private, max-age=31536000, immutable` | 强制校验 `sha256` 属于该节点**有效文件集合**（Docs-Only 下拦截脚本返回 `403`） |
| `POST /api/v1/connector/skills/:id/blobs/batch` | `{ version?: number, hashes: Sha256Hex[] }`（最多 50 个，总返回 <= 4 MiB） | `{ blobs: Record<string, { sha256, size, contentBase64 }> }` | 批量拉取多个小文件 Blob，消除同步瀑布流延迟 |
| `POST /api/v1/connector/skills/blobs/check` | `{ hashes: Sha256Hex[] }` | `{ existing: string[], missing: string[] }` | CLI `tboat skill publish` 增量上传查重 |
| `PUT /api/v1/connector/skills/blobs/:sha256` | Raw `application/octet-stream`（<= 2 MiB） | `{ sha256, size, isText, mimeType, created }` | CLI 上传缺失 Blob |
| `POST /api/v1/connector/skills/drafts` *(扩展现有)* | `SkillDraftSubmitPayload`（新增可选 `bundleFiles`, `bundleHash`, `requires`, `publishImmediately?`） | `201 { skill, version }` / `409` / `422` / `403` | 默认/边缘提交严格保持草稿态（不破坏既有 `api-integration.test.ts` #4）；CLI 传入 `sourceOrigin: 'manual'` 走手工创建/更新分支，若同时传 `publishImmediately: true` 则完整执行 `computeSkillReviewReasons` + RBAC 校验 |

#### C. 策略管理与服务器发现接口（扩展现有）

| 方法与路径 | 鉴权 | 扩展字段 | 说明 |
| --- | --- | --- | --- |
| `GET /api/v1/server-info` | Public | `capabilities` 含 `'skill_bundles'`；新增 `skillSigningKeys` | 客户端注册与验签公钥发现 |
| `PATCH /api/v1/teams/:teamId/settings` | Admin+ | 新增 `skillSyncMode`, `requireAdminReviewForScriptSkills`, `requireSeparateScriptReviewer` | 团队级脚本审批与 Docs-Only 开关 |
| `POST/PATCH /api/v1/departments...` | Admin+ | 新增 `skillSyncMode: 'inherit' \| 'full' \| 'docs_only'` | 部门级 Docs-Only 覆盖 |
| `PATCH /api/v1/teams/:teamId/nodes/:nodeId` *(新增)* | Admin+ | `{ skillSyncMode?: 'inherit' \| 'full' \| 'docs_only', name?: string }` | 节点级 Docs-Only 策略配置 |

#### D. 关键错误码规范
- `bundle_validation_failed` (`422`)：路径非法、扩展名禁止、体积/文件数超限、缺少根 `SKILL.md`、大小写重名等，附带 `issues: SkillBundleValidationIssue[]`。
- `bundle_symlink_forbidden` (`422`)：压缩包或输入包含软链接。
- `bundle_zip_bomb_detected` (`422`)：解压体积或压缩膨胀比超限。
- `bundle_blob_missing` (`422`)：提交引用的 `sha256` 在团队 `skill_blobs` 中不存在，附带 `missingHashes`。
- `bundle_hash_mismatch` (`422`)：客户端声明的 `bundleHash` 与服务端计算不符。
- `secret_scan_failed` (`422`)：任一文件命中 L0 敏感信息/注入/隐藏 Unicode，附带含 `filePath` 和 `line` 的 `findings`。
- `skill_dependency_cycle` (`422`)：跨 Skill 依赖成环，附带 `cycle: string[]`。
- `skill_dependency_scope_mismatch` (`422`)：全公司 Skill 试图依赖部门/私有 Skill 或跨部门依赖。
- `skill_dependency_unsatisfied` (`422`)：发布时依赖目标不存在、未发布或不满足版本约束。
- `direct_publish_requires_review` (`403`)：含脚本或高危/受策略限制的 Skill 禁止跳过草稿直发，附带 `reviewReasons`。
- `separate_reviewer_required` (`403`)：开启双人复核时提交人不能自审含脚本 Skill。
- `script_blob_blocked_by_policy` (`403`)：节点命中 `docs_only` 策略时尝试拉取被剥离脚本 Blob。

---

### 7.3 并行实施 Worker 文件归属划分（零文件重叠）

Phase 1（本架构师）已完成 `docs/SKILL_BUNDLE_DESIGN.md` 与 `packages/protocol/` 共享契约与工具函数。Phase 2 四个并行 Worker 严格按以下边界实施，**均不得再修改 `packages/protocol/` 与其他 Worker 归属文件**：

| Worker | 独占文件清单 | 核心交付 |
| --- | --- | --- |
| **`server`** | `apps/server/src/db/{schema,index,rls}.ts`<br>`apps/server/src/config.ts`<br>`apps/server/src/app.ts`<br>`apps/server/src/lib/{crypto,context,serializers,i18n,text-diff}.ts`<br>`apps/server/src/governance/structure-gate.ts`<br>`apps/server/src/services/skill-bundles.ts` *(新)*<br>`apps/server/src/services/skill-signing.ts` *(新)*<br>`apps/server/src/services/{skill-drafts,node-skills,skill-access,team-skill-service}.ts`<br>`apps/server/src/routes/{skills,nodes,departments,teams,server-info}.ts`<br>`apps/server/test/skill-bundles.test.ts` *(新)* | DB 表/列/RLS、内容寻址 Blob、Zip 安全解压、多文件校验与敏感扫描、依赖校验/环检测/Manifest 展开、脚本强制审批、Ed25519 签名、Docs-Only 裁剪与拦截、多文件 Diff、服务端集成与安全单测 |
| **`connector`** | `apps/connector/package.json`<br>`apps/connector/src/daemon/{config,api-client,daemon}.ts`<br>`apps/connector/src/sync/skill-sync.ts`<br>`apps/connector/src/sync/skill-publish.ts` *(新)*<br>`apps/connector/src/cli.ts`<br>`apps/connector/test/skill-bundle-sync.test.ts` *(新)*<br>`apps/connector/test/skill-publish.test.ts` *(新)*<br>`apps/connector/test/skill-sync.test.ts` | 目录级原子同步、本地文件 & Blob 缓存复用、逐文件 SHA-256 + `bundleHash` + Ed25519 验签、POSIX `0755` 权限恢复、非托管用户文件保留、AGY 延后保护兼容、扩展 `AGENTS.md`、本地 `docsOnly` 过滤、CLI `tboat skill publish <dir>` + `.skillignore`、同步与发布单测 |
| **`admin`** | `apps/admin/src/api.ts`<br>`apps/admin/src/Assets.tsx`<br>`apps/admin/src/SkillBundleEditor.tsx` *(新)*<br>`apps/admin/src/SkillBundleDiff.tsx` *(新)*<br>`apps/admin/src/assets.css`<br>`apps/admin/src/Organization.tsx`<br>`apps/admin/src/locales/*.json` | 文件夹拖拽 & Zip 上传、多文件树预览与在线编辑器、多文件版本 Diff（高亮脚本变更）、脚本审核警示横幅、团队/部门/节点 Docs-Only 与脚本治理开关、多语言词条 |
| **`desktop`** | `apps/desktop/src/shared/types.ts`<br>`apps/desktop/src/main/enterprise/bridge.ts`<br>`apps/desktop/src/main/agents/engine.ts`<br>`apps/desktop/src/renderer/components/SkillsView.tsx`<br>`apps/desktop/src/renderer/i18n/locales/enterprise.ts` | 自动连接钉扎签名公钥、同步摘要透传 Bundle 元数据（文件数/脚本标记/Docs-Only/子 Skill/依赖）、桌面端 Skill 详情与审核视图展示多文件树与多文件 Diff |

---

### 7.4 分层验证计划

1. **Protocol 层（Phase 1 验收）**：
   - `npm run build:protocol` && `npm run test --workspace=@tboat/protocol` && `npm run typecheck`
   - 覆盖测试：`sha256Hex` 对标 `node:crypto` 逐字节一致、路径穿越/控制字符/Windows 保留名/大小写冲突拦截、扩展名白/黑名单、`.skillignore` 规则（含 `!` 取反、`/**`、目录规则）、`computeBundleHash` 顺序无关与权限敏感、`requires` 解析与版本约束、三色 DFS 环检测、`expandSkillDependencies`、`filterDocsOnlyBundleFiles`、`extractEmbeddedSubSkills`、`diffSkillBundleFiles`、签名载荷确定性。
2. **Server 层（Phase 2）**：
   - `npm run test:server`
   - 覆盖测试：RLS 跨租户 Blob 隔离、同团队 Blob 去重、Zip Bomb（高膨胀比 & 超大流）与 Zip 软链接拦截、多文件脚本内嵌密钥拦截（返回精确 `filePath`/`line`）、依赖成环 `422` 与跨部门依赖拒绝、依赖自动展开与 `dependencyTargetAgents` 传递、含脚本 Skill 阻断直发与双人复核、Ed25519 签名验证与公钥轮换、Team/Dept/Node Docs-Only 裁剪及脚本 Blob `403` 拦截、多文件版本 Diff、旧单文件 Skill 100% 兼容。
3. **Connector 层（Phase 2）**：
   - `npm run test:connector`
   - 覆盖测试：多文件原子目录同步、v1->v2 仅修改 `SKILL.md` 时复用本地脚本不重复下载、损坏 Blob 哈希拦截并保留旧目录、错误 Ed25519 签名拒绝同步、POSIX `0755` 执行权限恢复、`nativeSkillContent` 仅改写根 `SKILL.md` 而子 Skill/脚本字节不变、目录内用户自建非托管文件完整保留且冲突时保护性跳过、AGY 活跃窗口延后常规更新但切 `docs_only`/撤回/回滚立即刷盘、`AGENTS.md` 多文件条目生成、CLI `skill publish <dir>` `.skillignore` 与软链接拒绝。
4. **Admin & Desktop 层（Phase 2）**：
   - `npm run typecheck` && `npm run build` && `npm run test:desktop`
   - 验证 Admin SPA 零报错构建、文件夹/Zip 上传与多文件 Diff 组件类型及交互、Desktop 同步摘要与详情展示编译通过。
