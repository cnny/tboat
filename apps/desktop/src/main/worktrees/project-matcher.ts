import fs from 'node:fs'
import path from 'node:path'
import { normalizeGitRemote } from '@tboat/protocol'
import type {
  AutoMatchAndEnsureInput,
  AutoMatchAndEnsureResult,
  Project,
  ProjectMatchCandidate,
  ProjectMatchResult
} from '../../shared/types.js'
import type { ProjectStore } from '../projects/store.js'
import type { StageProjectSuggestion, WorktreeManager } from './manager.js'

export type ProjectStackTag =
  | 'frontend'
  | 'backend'
  | 'mobile'
  | 'ios'
  | 'android'
  | 'harmony'
  | 'desktop'
  | 'monorepo'
  | 'go'
  | 'java'
  | 'rust'
  | 'php'
  | 'python'
  | 'node'

export interface MatcherEnterpriseProject {
  id: string
  name: string
  slug?: string | null
  description?: string | null
  gitRemote?: string | null
  gitRemoteAliases?: string[]
  status?: 'active' | 'archived'
}

export interface MatcherKnowledgeTerm {
  id?: string
  name: string
  aliases?: string[]
  projectIds?: string[]
  kind?: string
}

export interface MatcherHandoffGitRef {
  branch?: string | null
  commitSha?: string | null
  gitRemote?: string | null
  changedFiles?: string[]
  fromStageName?: string | null
}

export interface MatcherSiblingStageBinding {
  stageId: string
  stageName?: string | null
  localProjectId: string | null
  source?: 'manual' | 'auto' | 'agent'
}

export interface MatcherHistoricalBinding {
  requirementCode?: string | null
  requirementTitle: string
  stageName?: string | null
  localProjectId: string
  updatedAt?: string
}

export interface ProjectProfile {
  projectId: string
  name: string
  folderName: string
  folderPath: string
  isGitRepo: boolean
  gitRemote: string | null
  normalizedGitRemote: string | null
  gitRepoName: string | null
  instructions: string
  readmeSnippet: string
  docSummary: string
  domainKeywords: string[]
  packageName: string | null
  packageDescription: string
  stacks: ProjectStackTag[]
  frameworks: string[]
  topLevelEntries: string[]
  nestedRoots?: string[]
  mtimeSignature: string
}

export interface MatchLocalProjectInput {
  requirementTitle: string
  prdContent?: string
  stageName: string
  upstreamHandoffMarkdown?: string
  localProjects: Project[]
  enterpriseProjects?: MatcherEnterpriseProject[]
  knowledgeTerms?: MatcherKnowledgeTerm[]
  handoffGitRefs?: MatcherHandoffGitRef[]
  siblingStageBindings?: MatcherSiblingStageBinding[]
  historicalBindings?: MatcherHistoricalBinding[]
}

export interface EnrichedProjectMatchResult extends ProjectMatchResult {
  noLocalRepoReason?: string | null
  /**
   * Advisory soft hint when the requirement/stage mentions a stack not detected locally.
   * Never acts as a hard veto; surfaced to `fast_model` for semantic judgment.
   */
  softMissingStackHint?: string | null
  /**
   * True ONLY when `matchedProjectId` is backed by deterministic hard evidence
   * (exact Git remote match or a verified real file path on disk), allowing callers
   * to short-circuit `fast_model` LLM routing.
   */
  hasDeterministicEvidence?: boolean
}

export interface AutoMatchTier2Recommendation {
  recommendedProjectId: string | null
  recommendedProjectName?: string | null
  confidence: 'high' | 'medium' | 'low'
  reason: string
  noLocalRepoReason?: string | null
  fallbackReason?: string | null
  source?: 'fast_model' | 'manual_binding' | 'heuristic_fallback' | 'empty'
}

export interface EnrichedAutoMatchAndEnsureInput extends AutoMatchAndEnsureInput {
  spaceKey?: string | null
  deferWorktree?: boolean
  enterpriseProjects?: MatcherEnterpriseProject[]
  knowledgeTerms?: MatcherKnowledgeTerm[]
  handoffGitRefs?: MatcherHandoffGitRef[]
  siblingStageBindings?: MatcherSiblingStageBinding[]
  historicalBindings?: MatcherHistoricalBinding[]
  groupSessionId?: string | null
  requirementUpdatedAt?: string | null
}

export interface EnrichedAutoMatchAndEnsureResult extends AutoMatchAndEnsureResult {
  suggestion?: StageProjectSuggestion | null
  noLocalRepoReason?: string | null
  fallbackReason?: string | null
}

const SPA_FRAMEWORK_DEPS = new Set([
  'react',
  'react-dom',
  'vue',
  'nuxt',
  'next',
  '@angular/core',
  'svelte',
  'solid-js'
])

const FRONTEND_DEPS = [
  'react',
  'react-dom',
  'vue',
  'nuxt',
  'next',
  'vite',
  'tailwindcss',
  '@angular/core',
  'svelte',
  'solid-js',
  'antd',
  'element-plus',
  '@vitejs/plugin-react',
  '@vitejs/plugin-vue',
  'webpack',
  'sass',
  'less',
  '@radix-ui/react-dialog',
  'lucide-react'
]

const ASSET_ONLY_FRONTEND_DEPS = new Set(['webpack', 'sass', 'less'])

const BACKEND_DEPS = [
  'fastify',
  'express',
  '@nestjs/core',
  'koa',
  'hono',
  'prisma',
  '@prisma/client',
  'drizzle-orm',
  'typeorm',
  'sequelize',
  'mongoose',
  'pg',
  'mysql2',
  'ioredis',
  'bullmq',
  '@trpc/server',
  'graphql-yoga',
  'apollo-server',
  'egg',
  'midway'
]

const DESKTOP_DEPS = ['electron', 'electron-vite', '@tauri-apps/api', '@tauri-apps/cli']

const MOBILE_DEPS = ['react-native', 'expo', '@capacitor/core', '@ionic/react', '@ionic/vue']

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '.nuxt',
  'out',
  'target',
  'vendor',
  '.idea',
  '.vscode',
  '.cache',
  'coverage'
])

const SKIP_NESTED_SCAN_DIRS = new Set([
  'test',
  'tests',
  '__tests__',
  'docs',
  'doc',
  'scripts',
  'script',
  'deploy',
  'config',
  'database',
  'public',
  'resources',
  'routes',
  'storage',
  'bootstrap',
  'migrations',
  'fixtures',
  'assets',
  'tmp',
  'logs'
])

const GENERIC_PACKAGE_DESCRIPTIONS = new Set([
  'the laravel framework.',
  'the laravel framework',
  'laravel framework',
  'a vue.js project',
  'react app',
  'next.js app'
])

const LATIN_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'only', 'must', 'will',
  'when', 'then', 'else', 'true', 'false', 'null', 'none', 'all', 'any', 'not', 'are',
  'was', 'were', 'has', 'have', 'had', 'can', 'may', 'should', 'use', 'using', 'used',
  'new', 'old', 'src', 'app', 'apps', 'lib', 'pkg', 'packages', 'com', 'org', 'net',
  'http', 'https', 'git', 'ssh', 'www', 'url', 'md', 'json', 'yaml', 'yml', 'txt',
  'file', 'files', 'dir', 'code', 'repo', 'project', 'projects', 'local', 'default',
  'dev', 'prod', 'test', 'tests', 'run', 'build', 'start', 'install', 'yarn', 'npm',
  'pnpm', 'composer', 'docker', 'readme', 'claude', 'agents', 'cursor', 'generated',
  'updated', 'overview', 'purpose', 'structure', 'guide', 'rules', 'rule', 'skill',
  'skills', 'todo', 'fix', 'bug', 'feat', 'req', 'stage', 'status', 'data', 'type',
  'name', 'id', 'key', 'value', 'list', 'get', 'set', 'add', 'update', 'delete',
  'backend', 'frontend', 'server', 'client', 'service', 'services', 'api', 'web',
  'php', 'node', 'js', 'ts', 'go', 'java', 'rust', 'python', 'html', 'css', 'sql'
])

const CJK_STOPWORDS = new Set([
  '需求', '开发', '后端', '前端', '测试', '自测', '交付', '阶段', '项目', '仓库', '代码',
  '功能', '优化', '修复', '问题', '支持', '增加', '新增', '修改', '调整', '处理', '确认',
  '待确认', '事项', '范围', '验收', '要点', '排期', '飞书', '人员', '需求方', '工时',
  '小时', '提交', '重要', '紧急', '原表', '文档', '根据', '简述', '整理', '相关', '以及',
  '需要', '进行', '使用', '通过', '当前', '工作', '目录', '文件', '规则', '流程', '环境',
  '本地', '生产', '运行', '命令', '配置', '说明', '包含', '基于', '构建', '版本', '数据'
])

const profileCache = new Map<string, ProjectProfile>()
const inFlightAutoMatch = new Map<string, Promise<EnrichedAutoMatchAndEnsureResult>>()

export function clearProjectProfileCache(): void {
  profileCache.clear()
}

function accessibleEntry(target: string): fs.Stats | null {
  try {
    return fs.statSync(target)
  } catch {
    return null
  }
}

function safeStatMtime(targetPath: string): number {
  return accessibleEntry(targetPath)?.mtimeMs ?? 0
}

function safeReadText(filePath: string, maxBytes = 64 * 1024): string | null {
  try {
    const stat = fs.statSync(filePath)
    if (!stat.isFile()) return null
    if (stat.size <= maxBytes) {
      return fs.readFileSync(filePath, 'utf8')
    }
    const fd = fs.openSync(filePath, 'r')
    try {
      const buf = Buffer.alloc(maxBytes)
      const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0)
      return buf.subarray(0, bytesRead).toString('utf8')
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return null
  }
}

function parseGitRemoteOrigin(folderPath: string): {
  remote: string | null
  normalizedRemote: string | null
  repoName: string | null
} {
  const dotGitPath = path.join(folderPath, '.git')
  let gitConfigPath = path.join(dotGitPath, 'config')

  try {
    const st = fs.statSync(dotGitPath)
    if (st.isFile()) {
      const raw = safeReadText(dotGitPath, 2048) ?? ''
      const match = raw.match(/gitdir:\s*(.+)/i)
      if (match?.[1]) {
        const gitDir = path.resolve(folderPath, match[1].trim())
        gitConfigPath = path.join(gitDir, 'config')
        if (!fs.existsSync(gitConfigPath)) {
          const commonDirRaw = safeReadText(path.join(gitDir, 'commondir'), 1024)?.trim()
          if (commonDirRaw) {
            gitConfigPath = path.join(path.resolve(gitDir, commonDirRaw), 'config')
          }
        }
      }
    }
  } catch {
    return { remote: null, normalizedRemote: null, repoName: null }
  }

  const cfg = safeReadText(gitConfigPath, 32 * 1024)
  if (!cfg) return { remote: null, normalizedRemote: null, repoName: null }

  const originSection = cfg.match(/\[remote\s+"origin"\]([\s\S]*?)(?:\n\[|$)/)
  const searchBlock = originSection ? originSection[1]! : cfg
  const urlMatch = searchBlock.match(/^\s*url\s*=\s*(.+)$/m)
  const remote = urlMatch?.[1]?.trim() || null
  if (!remote) return { remote: null, normalizedRemote: null, repoName: null }

  const normalizedRemote = normalizeGitRemote(remote) || null
  const cleaned = remote.replace(/\.git$/i, '').replace(/\/+$/, '')
  const segments = cleaned.split(/[/:]/).filter(Boolean)
  const repoName = segments.length > 0 ? segments[segments.length - 1]! : null
  return { remote, normalizedRemote, repoName }
}

function inspectPackageJson(
  pkgPath: string,
  stacks: Set<ProjectStackTag>,
  frameworks: Set<string>,
  options?: { hasComposerJson?: boolean }
): { name: string | null; description: string; hasWorkspaces: boolean } | null {
  const raw = safeReadText(pkgPath, 128 * 1024)
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as {
      name?: unknown
      description?: unknown
      workspaces?: unknown
      dependencies?: Record<string, unknown>
      devDependencies?: Record<string, unknown>
    }
    stacks.add('node')
    const prodDeps = new Set<string>(Object.keys(parsed.dependencies ?? {}))
    const devDeps = new Set<string>(Object.keys(parsed.devDependencies ?? {}))
    const allDeps = new Set<string>([...prodDeps, ...devDeps])

    const isPhpAssetBundle = Boolean(options?.hasComposerJson || allDeps.has('laravel-mix'))
    const hasProdSpaFramework = Array.from(SPA_FRAMEWORK_DEPS).some((dep) => prodDeps.has(dep))
    const hasAnySpaFramework = Array.from(SPA_FRAMEWORK_DEPS).some((dep) => allDeps.has(dep))

    for (const dep of FRONTEND_DEPS) {
      if (!allDeps.has(dep)) continue
      const isAssetOnlyDev = ASSET_ONLY_FRONTEND_DEPS.has(dep) && !prodDeps.has(dep)
      // Do not tag PHP/Laravel Mix backends as `frontend` merely from sass/less/webpack devDependencies.
      if (isPhpAssetBundle && !hasProdSpaFramework) {
        continue
      }
      if (isAssetOnlyDev && !hasAnySpaFramework && !allDeps.has('vite') && !allDeps.has('tailwindcss')) {
        // Still allow standalone webpack frontends if they use React/Babel or browser-extension tooling.
        const hasFrontendBuildCue =
          allDeps.has('@babel/preset-react') ||
          allDeps.has('react') ||
          allDeps.has('vue-loader') ||
          allDeps.has('css-loader') ||
          allDeps.has('html-webpack-plugin')
        if (!hasFrontendBuildCue) continue
      }

      stacks.add('frontend')
      if (dep === 'react' || dep === 'react-dom') frameworks.add('react')
      else if (dep === 'vue') frameworks.add('vue')
      else if (dep === 'next') frameworks.add('next')
      else if (dep === 'nuxt') frameworks.add('nuxt')
      else if (dep === 'vite') frameworks.add('vite')
      else if (dep === 'tailwindcss') frameworks.add('tailwind')
      else if (dep === '@angular/core') frameworks.add('angular')
      else if (dep === 'svelte') frameworks.add('svelte')
    }

    if (!isPhpAssetBundle && (allDeps.has('@babel/preset-react') || allDeps.has('@material-ui/core'))) {
      stacks.add('frontend')
      frameworks.add('react')
    }

    for (const dep of BACKEND_DEPS) {
      if (allDeps.has(dep)) {
        stacks.add('backend')
        if (dep === 'fastify') frameworks.add('fastify')
        else if (dep === 'express') frameworks.add('express')
        else if (dep === '@nestjs/core') frameworks.add('nestjs')
        else if (dep === 'koa') frameworks.add('koa')
        else if (dep === 'hono') frameworks.add('hono')
        else if (dep === 'prisma' || dep === '@prisma/client') frameworks.add('prisma')
        else if (dep === 'drizzle-orm') frameworks.add('drizzle')
        else if (dep === 'typeorm') frameworks.add('typeorm')
        else if (dep === 'mongoose') frameworks.add('mongoose')
      }
    }

    for (const dep of DESKTOP_DEPS) {
      if (allDeps.has(dep)) {
        stacks.add('desktop')
        if (dep.includes('electron')) frameworks.add('electron')
        if (dep.includes('tauri')) frameworks.add('tauri')
      }
    }

    for (const dep of MOBILE_DEPS) {
      if (allDeps.has(dep)) {
        stacks.add('mobile')
        if (dep === 'react-native' || dep === 'expo') frameworks.add('react-native')
      }
    }

    const hasWorkspaces = Boolean(parsed.workspaces)
    if (hasWorkspaces) {
      stacks.add('monorepo')
    }

    return {
      name: typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : null,
      description: typeof parsed.description === 'string' ? parsed.description.trim() : '',
      hasWorkspaces
    }
  } catch {
    return null
  }
}

function inspectDirectoryStacks(
  dirPath: string,
  stacks: Set<ProjectStackTag>,
  frameworks: Set<string>,
  options?: { isRoot?: boolean }
): {
  hasManifest: boolean
  pkg: { name: string | null; description: string; hasWorkspaces: boolean } | null
  composerDescription: string
  pubspecSummary: string
  topEntries: string[]
} {
  let topEntries: string[] = []
  try {
    topEntries = fs
      .readdirSync(dirPath)
      .filter((name) => !IGNORED_DIRS.has(name) && !name.startsWith('.DS_Store'))
      .slice(0, 80)
  } catch {
    topEntries = []
  }

  const topSet = new Set(topEntries.map((e) => e.toLowerCase()))
  let hasManifest = false
  let composerDescription = ''
  let pubspecSummary = ''

  const hasComposerJson = fs.existsSync(path.join(dirPath, 'composer.json'))
  const pkg = inspectPackageJson(path.join(dirPath, 'package.json'), stacks, frameworks, {
    hasComposerJson
  })
  if (pkg) hasManifest = true

  if (
    options?.isRoot &&
    (topSet.has('pnpm-workspace.yaml') ||
      topSet.has('turbo.json') ||
      (topSet.has('apps') && topSet.has('packages')))
  ) {
    stacks.add('monorepo')
  }

  if (fs.existsSync(path.join(dirPath, 'go.mod'))) {
    hasManifest = true
    stacks.add('backend')
    stacks.add('go')
    frameworks.add('go')
    const goMod = safeReadText(path.join(dirPath, 'go.mod'), 8192) ?? ''
    if (/gin-gonic\/gin/i.test(goMod)) frameworks.add('gin')
    if (/labstack\/echo/i.test(goMod)) frameworks.add('echo')
    if (/gofiber\/fiber/i.test(goMod)) frameworks.add('fiber')
  }

  if (fs.existsSync(path.join(dirPath, 'pom.xml'))) {
    hasManifest = true
    stacks.add('backend')
    stacks.add('java')
    frameworks.add('java')
    const pom = safeReadText(path.join(dirPath, 'pom.xml'), 16 * 1024) ?? ''
    if (/spring-boot/i.test(pom)) frameworks.add('spring')
  }

  if (
    fs.existsSync(path.join(dirPath, 'build.gradle')) ||
    fs.existsSync(path.join(dirPath, 'build.gradle.kts'))
  ) {
    hasManifest = true
    const gradle =
      safeReadText(path.join(dirPath, 'build.gradle'), 16 * 1024) ??
      safeReadText(path.join(dirPath, 'build.gradle.kts'), 16 * 1024) ??
      ''
    if (/com\.android\.(application|library)/i.test(gradle) || topSet.has('android')) {
      stacks.add('mobile')
      stacks.add('android')
      frameworks.add('android')
      if (/kotlin/i.test(gradle)) frameworks.add('kotlin')
    } else {
      stacks.add('backend')
      stacks.add('java')
      frameworks.add('java')
      if (/spring/i.test(gradle)) frameworks.add('spring')
    }
  }

  if (fs.existsSync(path.join(dirPath, 'Cargo.toml'))) {
    hasManifest = true
    const cargo = safeReadText(path.join(dirPath, 'Cargo.toml'), 16 * 1024) ?? ''
    stacks.add('rust')
    frameworks.add('rust')
    if (/tauri/i.test(cargo)) {
      stacks.add('desktop')
      frameworks.add('tauri')
    } else {
      stacks.add('backend')
    }
  }

  if (hasComposerJson) {
    hasManifest = true
    stacks.add('backend')
    stacks.add('php')
    frameworks.add('php')
    const comp = safeReadText(path.join(dirPath, 'composer.json'), 16 * 1024) ?? ''
    if (/laravel/i.test(comp)) frameworks.add('laravel')
    if (/symfony/i.test(comp)) frameworks.add('symfony')
    if (/dcat\/laravel-admin/i.test(comp)) frameworks.add('dcat-admin')
    try {
      const parsed = JSON.parse(comp) as { description?: unknown }
      if (typeof parsed.description === 'string') {
        const desc = parsed.description.trim()
        if (desc && !GENERIC_PACKAGE_DESCRIPTIONS.has(desc.toLowerCase())) {
          composerDescription = desc
        }
      }
    } catch {
      // ignore malformed composer.json
    }
  }

  if (
    fs.existsSync(path.join(dirPath, 'pyproject.toml')) ||
    fs.existsSync(path.join(dirPath, 'requirements.txt')) ||
    fs.existsSync(path.join(dirPath, 'manage.py'))
  ) {
    hasManifest = true
    stacks.add('backend')
    stacks.add('python')
    frameworks.add('python')
    const pyText =
      (safeReadText(path.join(dirPath, 'pyproject.toml'), 16 * 1024) ?? '') +
      '\n' +
      (safeReadText(path.join(dirPath, 'requirements.txt'), 16 * 1024) ?? '')
    if (/fastapi/i.test(pyText)) frameworks.add('fastapi')
    if (/django/i.test(pyText)) frameworks.add('django')
    if (/flask/i.test(pyText)) frameworks.add('flask')
  }

  if (
    fs.existsSync(path.join(dirPath, 'oh-package.json5')) ||
    fs.existsSync(path.join(dirPath, 'build-profile.json5')) ||
    topSet.has('appscope')
  ) {
    hasManifest = true
    stacks.add('mobile')
    stacks.add('harmony')
    frameworks.add('harmony')
    frameworks.add('arkts')
  }

  if (
    topSet.has('ios') ||
    fs.existsSync(path.join(dirPath, 'Package.swift')) ||
    fs.existsSync(path.join(dirPath, 'Podfile')) ||
    topEntries.some((e) => /\.xcodeproj$|\.xcworkspace$/i.test(e))
  ) {
    hasManifest = true
    stacks.add('mobile')
    stacks.add('ios')
    frameworks.add('ios')
    frameworks.add('swift')
  }

  if (
    topSet.has('android') ||
    fs.existsSync(path.join(dirPath, 'app', 'src', 'main', 'AndroidManifest.xml')) ||
    fs.existsSync(path.join(dirPath, 'android', 'app', 'src', 'main', 'AndroidManifest.xml'))
  ) {
    hasManifest = true
    stacks.add('mobile')
    stacks.add('android')
    frameworks.add('android')
  }

  if (fs.existsSync(path.join(dirPath, 'pubspec.yaml'))) {
    hasManifest = true
    stacks.add('mobile')
    stacks.add('ios')
    stacks.add('android')
    frameworks.add('flutter')
    const pubspec = safeReadText(path.join(dirPath, 'pubspec.yaml'), 4096) ?? ''
    const descMatch = pubspec.match(/^\s*description\s*:\s*["']?(.+?)["']?\s*$/m)
    if (descMatch?.[1]) {
      pubspecSummary = descMatch[1].trim()
    }
  }

  return { hasManifest, pkg, composerDescription, pubspecSummary, topEntries }
}

function listImmediateCandidateSubdirs(folderPath: string): string[] {
  try {
    return fs
      .readdirSync(folderPath, { withFileTypes: true })
      .filter((d) => {
        if (!d.isDirectory()) return false
        const lower = d.name.toLowerCase()
        if (d.name.startsWith('.') || IGNORED_DIRS.has(d.name) || SKIP_NESTED_SCAN_DIRS.has(lower)) {
          return false
        }
        return true
      })
      .map((d) => d.name)
      .sort()
      .slice(0, 12)
  } catch {
    return []
  }
}

export function cleanDocText(raw: string, maxChars = 600): string {
  if (!raw) return ''
  let text = raw
    // Strip HTML comments
    .replace(/<!--[\s\S]*?-->/g, ' ')
    // Strip HTML badge/logo paragraphs & links/images
    .replace(/<p[^>]*align\s*=\s*["']?center["']?[^>]*>[\s\S]*?<\/p>/gi, ' ')
    .replace(/<a[^>]*>\s*<img[^>]*>\s*<\/a>/gi, ' ')
    .replace(/<img[^>]*>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    // Strip markdown badge/image links
    .replace(/\[!\[[^\]]*]\([^)]*\)]\([^)]*\)/g, ' ')
    .replace(/!\[[^\]]*]\([^)]*\)/g, ' ')
    // Strip fenced code blocks (often noisy setup commands or jks configs)
    .replace(/```[\s\S]*?```/g, ' ')

  const lines = text
    .split(/\r?\n/)
    .map((line) => line.replace(/^#{1,6}\s*/, '').replace(/^>\s*/, '').trim())
    .filter((line) => {
      if (!line) return false
      if (/^[-*_=\s|]+$/.test(line)) return false
      if (/^@(?:AGENTS|CLAUDE)\.md$/i.test(line)) return false
      if (/^\*{0,2}(?:Generated|Updated)\*{0,2}\s*:/i.test(line)) return false
      return true
    })

  const deduped: string[] = []
  const seen = new Set<string>()
  for (const line of lines) {
    const normalized = line.replace(/\s+/g, ' ').trim()
    if (!normalized) continue
    const key = normalized.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    deduped.push(normalized)
    if (deduped.join(' | ').length >= maxChars + 120) break
  }

  const joined = deduped.join(' | ').replace(/\s+/g, ' ').trim()
  return joined.length <= maxChars ? joined : `${joined.slice(0, maxChars - 1).trimEnd()}…`
}

function readCleanedDocFile(filePath: string, maxBytes = 8192, maxChars = 500): string {
  const raw = safeReadText(filePath, maxBytes)
  if (!raw?.trim()) return ''
  return cleanDocText(raw, maxChars)
}

function buildDocSummary(options: {
  instructions: string
  folderPath: string
  nestedRoots: string[]
  packageDescription: string
  composerDescription: string
  pubspecSummary: string
  readmeSnippet: string
}): string {
  const parts: string[] = []
  const pushPart = (value: string) => {
    const cleaned = value.trim()
    if (!cleaned) return
    if (parts.some((p) => p.toLowerCase().includes(cleaned.toLowerCase()))) return
    parts.push(cleaned)
  }

  if (options.instructions.trim()) {
    pushPart(cleanDocText(options.instructions, 260))
  }

  // Prefer AGENTS.md / CLAUDE.md / GEMINI.md / .cursorrules at root, then nested manifest roots
  const docDirs = [options.folderPath, ...options.nestedRoots]
  const docNames = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', '.cursorrules']
  let foundGuidanceDocs = 0
  for (const dir of docDirs) {
    for (const fileName of docNames) {
      const snippet = readCleanedDocFile(path.join(dir, fileName), 12 * 1024, 360)
      if (!snippet || snippet.length < 12) continue
      pushPart(snippet)
      foundGuidanceDocs += 1
      if (parts.join(' · ').length >= 520 || foundGuidanceDocs >= 2) break
    }
    if (parts.join(' · ').length >= 520 || foundGuidanceDocs >= 2) break
  }

  const pkgDesc = options.packageDescription.trim()
  if (pkgDesc && !GENERIC_PACKAGE_DESCRIPTIONS.has(pkgDesc.toLowerCase())) {
    pushPart(pkgDesc)
  }
  if (options.composerDescription.trim()) {
    pushPart(options.composerDescription)
  }
  if (options.pubspecSummary.trim()) {
    pushPart(options.pubspecSummary)
  }

  const cleanedReadme = cleanDocText(options.readmeSnippet, 320)
  if (cleanedReadme && (cleanedReadme.length >= 10 || parts.length === 0)) {
    pushPart(cleanedReadme)
  }

  const combined = parts.join(' · ').replace(/\s+/g, ' ').trim()
  return combined.length <= 600 ? combined : `${combined.slice(0, 599).trimEnd()}…`
}

export function extractDomainKeywords(texts: Array<string | null | undefined>, maxKeywords = 40): string[] {
  const latinOut: string[] = []
  const cjkOut: string[] = []
  const seen = new Set<string>()
  const latinCap = Math.ceil(maxKeywords * 0.65)
  const cjkCap = Math.max(8, maxKeywords - latinCap)

  const addLatin = (token: string) => {
    if (latinOut.length >= latinCap) return
    const norm = token.trim().toLowerCase()
    if (!norm || norm.length < 2 || seen.has(norm)) return
    if (LATIN_STOPWORDS.has(norm) || /^\d+$/.test(norm)) return
    if (/\.(?:md|json|yaml|yml|txt|lock|php|ts|js|go|py|rb|sh)$/i.test(norm)) return
    if (norm === 'os' || norm === 'ai' || norm === 'ui') return
    seen.add(norm)
    latinOut.push(norm)
  }

  const addCjk = (token: string) => {
    if (cjkOut.length >= cjkCap) return
    const norm = token.trim()
    if (!norm || norm.length < 2 || seen.has(norm)) return
    if (CJK_STOPWORDS.has(norm)) return
    seen.add(norm)
    cjkOut.push(norm)
  }

  for (const raw of texts) {
    if (!raw) continue
    // 1. Compound identifiers (hyphen/dot/underscore) and their subparts
    for (const m of raw.matchAll(/[a-zA-Z][a-zA-Z0-9._-]{1,40}/g)) {
      if (latinOut.length >= latinCap) break
      const full = m[0].replace(/^[._-]+|[._-]+$/g, '')
      if (!full) continue
      const lower = full.toLowerCase()
      if (lower.includes('-') || lower.includes('.') || lower.includes('_')) {
        if (lower.length >= 4 && lower.length <= 40) addLatin(lower)
        for (const sub of lower.split(/[._-]+/)) {
          if (sub.length >= 2) addLatin(sub)
        }
      } else {
        addLatin(lower)
        const camelParts = full.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/\s+/)
        if (camelParts.length > 1 && camelParts.every((p) => p.length >= 2)) {
          for (const part of camelParts) addLatin(part)
        }
      }
    }

    // 2. Meaningful CJK phrases (2..8 chars between punctuation/whitespace/Latin)
    for (const m of raw.matchAll(/[\u4e00-\u9fff]{2,12}/g)) {
      if (cjkOut.length >= cjkCap) break
      const phrase = m[0]
      if (phrase.length <= 8) {
        addCjk(phrase)
      } else {
        addCjk(phrase.slice(0, 4))
        addCjk(phrase.slice(-4))
      }
    }
  }

  return [...latinOut, ...cjkOut].slice(0, maxKeywords)
}

function computeMtimeSignature(folderPath: string, projectUpdatedAt: string, childDirs: string[]): string {
  const probes = [
    folderPath,
    path.join(folderPath, 'package.json'),
    path.join(folderPath, 'go.mod'),
    path.join(folderPath, 'pom.xml'),
    path.join(folderPath, 'Cargo.toml'),
    path.join(folderPath, 'composer.json'),
    path.join(folderPath, 'pyproject.toml'),
    path.join(folderPath, 'pubspec.yaml'),
    path.join(folderPath, 'build.gradle'),
    path.join(folderPath, 'build.gradle.kts'),
    path.join(folderPath, 'Package.swift'),
    path.join(folderPath, 'Podfile'),
    path.join(folderPath, 'oh-package.json5'),
    path.join(folderPath, 'README.md'),
    path.join(folderPath, 'CLAUDE.md'),
    path.join(folderPath, 'AGENTS.md'),
    path.join(folderPath, 'GEMINI.md'),
    path.join(folderPath, '.cursorrules'),
    path.join(folderPath, 'apps'),
    path.join(folderPath, 'packages'),
    path.join(folderPath, 'src'),
    path.join(folderPath, '.git', 'config')
  ]

  for (const child of childDirs) {
    const childPath = path.join(folderPath, child)
    probes.push(
      path.join(childPath, 'pubspec.yaml'),
      path.join(childPath, 'oh-package.json5'),
      path.join(childPath, 'Package.swift'),
      path.join(childPath, 'go.mod'),
      path.join(childPath, 'composer.json'),
      path.join(childPath, 'package.json'),
      path.join(childPath, 'CLAUDE.md'),
      path.join(childPath, 'AGENTS.md')
    )
  }

  return `${projectUpdatedAt}|${probes.map(safeStatMtime).join(',')}`
}

export function scanProjectProfile(project: Project): ProjectProfile | null {
  const rawFolder = project.folderPath?.trim()
  if (!rawFolder) return null
  const folderPath = path.resolve(rawFolder)
  if (!accessibleEntry(folderPath)?.isDirectory()) return null

  const childDirs = listImmediateCandidateSubdirs(folderPath)
  const cacheKey = `${project.id}::${folderPath}`
  const mtimeSignature = computeMtimeSignature(folderPath, project.updatedAt || '', childDirs)
  const cached = profileCache.get(cacheKey)
  if (cached && cached.mtimeSignature === mtimeSignature) {
    return cached
  }

  const stacks = new Set<ProjectStackTag>()
  const frameworks = new Set<string>()

  const isGitRepo = fs.existsSync(path.join(folderPath, '.git'))
  const {
    remote: gitRemote,
    normalizedRemote: normalizedGitRemote,
    repoName: gitRepoName
  } = isGitRepo
    ? parseGitRemoteOrigin(folderPath)
    : { remote: null, normalizedRemote: null, repoName: null }

  const rootScan = inspectDirectoryStacks(folderPath, stacks, frameworks, { isRoot: true })
  const topLevelEntries = rootScan.topEntries

  // Monorepo containers: apps/* and packages/*
  for (const container of ['apps', 'packages']) {
    const containerDir = path.join(folderPath, container)
    if (!fs.existsSync(containerDir)) continue
    try {
      const subdirs = fs
        .readdirSync(containerDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !IGNORED_DIRS.has(d.name))
        .slice(0, 8)
      for (const sub of subdirs) {
        const subDirPath = path.join(containerDir, sub.name)
        inspectPackageJson(path.join(subDirPath, 'package.json'), stacks, frameworks, {
          hasComposerJson: fs.existsSync(path.join(subDirPath, 'composer.json'))
        })
      }
    } catch {
      // Ignore unreadable subdirs
    }
  }

  // 1-level child directory manifest & nested app root detection (e.g. coupert-flutter/coupert/)
  const nestedRoots: string[] = []
  let nestedComposerDesc = ''
  let nestedPubspecSummary = ''
  let nestedPkgDesc = ''
  for (const child of childDirs) {
    if (child === 'apps' || child === 'packages') continue
    const childPath = path.join(folderPath, child)
    const childHasDoc =
      fs.existsSync(path.join(childPath, 'AGENTS.md')) ||
      fs.existsSync(path.join(childPath, 'CLAUDE.md'))
    const childHasManifestFile =
      fs.existsSync(path.join(childPath, 'pubspec.yaml')) ||
      fs.existsSync(path.join(childPath, 'oh-package.json5')) ||
      fs.existsSync(path.join(childPath, 'Package.swift')) ||
      fs.existsSync(path.join(childPath, 'Podfile')) ||
      fs.existsSync(path.join(childPath, 'go.mod')) ||
      fs.existsSync(path.join(childPath, 'composer.json')) ||
      fs.existsSync(path.join(childPath, 'package.json')) ||
      fs.existsSync(path.join(childPath, 'Cargo.toml')) ||
      fs.existsSync(path.join(childPath, 'build.gradle')) ||
      fs.existsSync(path.join(childPath, 'build.gradle.kts')) ||
      fs.existsSync(path.join(childPath, 'app', 'src', 'main', 'AndroidManifest.xml')) ||
      fs.existsSync(path.join(childPath, 'android', 'app', 'src', 'main', 'AndroidManifest.xml'))

    if (!childHasManifestFile && !childHasDoc) continue
    // Avoid misclassifying backend-only sub-tool folders (e.g. mcp-admin inside Laravel repo) when root already has stacks.
    if (rootScan.hasManifest && !childHasManifestFile) continue
    if (
      rootScan.hasManifest &&
      fs.existsSync(path.join(childPath, 'package.json')) &&
      !fs.existsSync(path.join(childPath, 'pubspec.yaml')) &&
      !fs.existsSync(path.join(childPath, 'go.mod')) &&
      !fs.existsSync(path.join(childPath, 'composer.json')) &&
      !fs.existsSync(path.join(childPath, 'oh-package.json5')) &&
      !fs.existsSync(path.join(childPath, 'Package.swift'))
    ) {
      continue
    }

    const childScan = inspectDirectoryStacks(childPath, stacks, frameworks)
    if (childScan.hasManifest || childHasDoc) {
      nestedRoots.push(childPath)
      if (!nestedComposerDesc && childScan.composerDescription) nestedComposerDesc = childScan.composerDescription
      if (!nestedPubspecSummary && childScan.pubspecSummary) nestedPubspecSummary = childScan.pubspecSummary
      if (!nestedPkgDesc && childScan.pkg?.description) nestedPkgDesc = childScan.pkg.description
    }
  }

  // README first paragraph / snippet (root first, then nested root)
  let readmeSnippet = ''
  const readmeDirs = [folderPath, ...nestedRoots]
  for (const dir of readmeDirs) {
    for (const candidate of ['README.md', 'readme.md', 'README.zh-CN.md', 'README.txt']) {
      const text = safeReadText(path.join(dir, candidate), 4096)
      if (text?.trim()) {
        readmeSnippet = text.trim().slice(0, 1200)
        break
      }
    }
    if (readmeSnippet) break
  }

  const packageDescription = rootScan.pkg?.description || nestedPkgDesc
  const docSummary = buildDocSummary({
    instructions: project.instructions ?? '',
    folderPath,
    nestedRoots,
    packageDescription,
    composerDescription: rootScan.composerDescription || nestedComposerDesc,
    pubspecSummary: rootScan.pubspecSummary || nestedPubspecSummary,
    readmeSnippet
  })

  const folderName = path.basename(folderPath)
  const domainKeywords = extractDomainKeywords([
    project.name,
    folderName,
    gitRepoName,
    rootScan.pkg?.name,
    project.instructions,
    docSummary,
    Array.from(frameworks).join(' '),
    topLevelEntries
      .filter((e) => !/^(?:app|src|lib|config|docs|public|resources|routes|storage|tests?|scripts?|deploy|bootstrap|database|vendor|node_modules)$/i.test(e))
      .slice(0, 12)
      .join(' ')
  ])

  const profile: ProjectProfile = {
    projectId: project.id,
    name: project.name,
    folderName,
    folderPath,
    isGitRepo,
    gitRemote,
    normalizedGitRemote,
    gitRepoName,
    instructions: project.instructions ?? '',
    readmeSnippet,
    docSummary,
    domainKeywords,
    packageName: rootScan.pkg?.name ?? null,
    packageDescription,
    stacks: Array.from(stacks),
    frameworks: Array.from(frameworks),
    topLevelEntries,
    ...(nestedRoots.length ? { nestedRoots } : {}),
    mtimeSignature
  }

  profileCache.set(cacheKey, profile)
  return profile
}

type StageRole =
  | 'frontend'
  | 'backend'
  | 'android'
  | 'ios'
  | 'harmony'
  | 'mobile'
  | 'desktop'
  | 'qa'
  | 'design'
  | 'general'

function detectStageRole(stageName: string): StageRole {
  const s = stageName.trim()
  if (!s) return 'general'
  if (/鸿蒙|harmony|arkts|openharmony/i.test(s)) return 'harmony'
  if (/\bandroid\b|安卓|kotlin/i.test(s)) return 'android'
  if (/\bios\b|swift/i.test(s)) return 'ios'
  if (/移动端|客户端|flutter|react[\s-]*native|\bmobile\b/i.test(s)) return 'mobile'
  if (/桌面端|desktop|electron|tauri/i.test(s)) return 'desktop'
  if (/前端|frontend|\bweb\b|\bh5\b|\bfe\b|页面开发|ui\s*开发|小程序/i.test(s)) return 'frontend'
  if (/后端|backend|服务端|server|\bapi\b|\bbe\b|接口开发|脚本开发|数据开发/i.test(s)) return 'backend'
  if (/自测|测试|\bqa\b|验收|交付|联调|回归/i.test(s)) return 'qa'
  if (/设计|方案|评审|原型|\bprd\b|需求分析|规划/i.test(s)) return 'design'
  return 'general'
}

function areDisciplinesCompatible(fromRole: StageRole, toRole: StageRole): boolean {
  if (toRole === 'qa' || toRole === 'general' || toRole === 'design') return true
  if (fromRole === 'general' || fromRole === 'design' || fromRole === 'qa') return true
  if (fromRole === toRole) return true
  if (
    (fromRole === 'mobile' && (toRole === 'android' || toRole === 'ios' || toRole === 'harmony')) ||
    (toRole === 'mobile' && (fromRole === 'android' || fromRole === 'ios' || fromRole === 'harmony'))
  ) {
    return true
  }
  return false
}

function extractRelativePaths(text: string): string[] {
  const files = new Set<string>()
  const tokens = text.matchAll(/(?:^|[\s`"'(\[，。、：:,;])([@\w.-]+(?:\/[\w@.-]+)+)(?=$|[\s`"'\)\]，。、：:,;!?])/gu)
  for (const [, raw] of tokens) {
    const token = raw.replace(/^\.\//, '').replace(/\.$/, '')
    if (!token || token.includes('..') || token.startsWith('@')) continue
    if (/^https?:\/\//i.test(token)) continue
    if (files.size < 80) files.add(token)
  }
  return Array.from(files)
}

function findExistingFileInProfile(profile: ProjectProfile, candidatePaths: string[]): string | null {
  const roots = [profile.folderPath, ...(profile.nestedRoots ?? [])]
  for (const rel of candidatePaths) {
    const cleaned = rel.replace(/^\/+/, '').replace(/^\.\//, '')
    if (!cleaned || cleaned.includes('..')) continue
    for (const root of roots) {
      const full = path.resolve(root, cleaned)
      if (full.startsWith(root + path.sep) && accessibleEntry(full)?.isFile()) {
        return rel
      }
    }
  }
  return null
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function textContainsIdentifier(text: string, identifier: string): boolean {
  if (!text || !identifier || identifier.length < 3) return false
  const escaped = escapeRegExp(identifier)
  const re = new RegExp(`(?<![a-zA-Z0-9_-])${escaped}(?![a-zA-Z0-9_-])`, 'i')
  return re.test(text)
}

function textContainsTerm(text: string, term: string): boolean {
  const trimmed = term.trim()
  if (!text || !trimmed || trimmed.length < 2) return false
  if (/[\u4e00-\u9fff]/.test(trimmed)) {
    return text.toLowerCase().includes(trimmed.toLowerCase())
  }
  return textContainsIdentifier(text, trimmed)
}

function matchEnterpriseProjectForProfile(
  profile: ProjectProfile,
  enterpriseProjects?: MatcherEnterpriseProject[]
): MatcherEnterpriseProject | null {
  if (!enterpriseProjects?.length || !profile.normalizedGitRemote) return null
  const target = profile.normalizedGitRemote
  for (const ep of enterpriseProjects) {
    if (ep.status === 'archived') continue
    const primary = ep.gitRemote ? normalizeGitRemote(ep.gitRemote) : ''
    if (primary && primary === target) return ep
    const aliases = (ep.gitRemoteAliases ?? []).map((a) => normalizeGitRemote(a)).filter(Boolean)
    if (aliases.includes(target)) return ep
  }
  return null
}

function detectSoftMissingStackHint(options: {
  stageName: string
  stageRole: StageRole
  requirementTitle: string
  prdContent: string
  profiles: ProjectProfile[]
}): string | null {
  const { stageName, stageRole, requirementTitle, prdContent, profiles } = options
  if (!profiles.length) return '没有可用的本地项目'

  const hasStack = (tag: ProjectStackTag) => profiles.some((p) => p.stacks.includes(tag))
  const hasFramework = (fw: string) => profiles.some((p) => p.frameworks.includes(fw))

  // 1. Advisory stage-role platform absence hint (never a hard veto)
  if (stageRole === 'android' && !hasStack('android') && !hasStack('mobile')) {
    return '当前阶段需要 Android 移动端仓库，但已添加的本地项目中未找到 Android / Flutter 项目'
  }
  if (stageRole === 'ios' && !hasStack('ios') && !hasStack('mobile')) {
    return '当前阶段需要 iOS 移动端仓库，但已添加的本地项目中未找到 iOS / Flutter 项目'
  }
  if (stageRole === 'harmony' && !hasStack('harmony')) {
    return '当前阶段需要鸿蒙 (HarmonyOS) 仓库，但已添加的本地项目中未找到对应项目'
  }
  if (stageRole === 'desktop' && !hasStack('desktop')) {
    return '当前阶段需要桌面端仓库，但已添加的本地项目中未找到 Electron / Tauri 项目'
  }

  const titleAndStage = `${stageName}\n${requirementTitle}`
  const combined = `${stageName}\n${requirementTitle}\n${prdContent}`

  // 2. Advisory title platform cue when no matching mobile repo exists locally
  if (
    (/\bandroid\b|安卓/i.test(titleAndStage)) &&
    stageRole !== 'backend' &&
    !hasStack('android') &&
    !hasStack('mobile')
  ) {
    return '需求涉及 Android 移动端开发，但当前已添加的本地项目中未找到 Android / Flutter 仓库'
  }
  if (
    (/\bharmonyos\b|鸿蒙/i.test(titleAndStage)) &&
    stageRole !== 'backend' &&
    !hasStack('harmony')
  ) {
    return '需求涉及鸿蒙 (HarmonyOS) 开发，但当前已添加的本地项目中未找到对应仓库'
  }

  // 3. Advisory framework/language cue (soft hint only; fast_model decides semantically)
  const mentionsNextJs = /\bnext\.?js\b|nextjs[-_.a-z0-9]*/i.test(combined)
  const mentionsGoPrimary =
    /(?:^|[\s，。、；(（])(?:go|golang)\s*(?:服务|后端|仓库|项目|接口|权限)/i.test(combined) ||
    /\.go(?:\b|[\s`"',，。])/i.test(combined)

  if (mentionsNextJs && mentionsGoPrimary && !hasFramework('next') && !hasStack('go')) {
    return '需求涉及 Next.js / Go 仓库，但当前已添加的本地项目中未找到对应仓库'
  }
  if (mentionsNextJs && !hasFramework('next') && !profiles.some((p) => p.name.toLowerCase().includes('next'))) {
    return '需求涉及 Next.js 仓库，但当前已添加的本地项目中未找到 Next.js 项目'
  }
  if (mentionsGoPrimary && !hasStack('go')) {
    return '需求涉及 Go 服务仓库，但当前已添加的本地项目中未找到 Go 项目'
  }

  return null
}

function projectMatchesLanguageHint(profile: ProjectProfile, text: string): string | null {
  if (/\bphp\b|laravel|artisan/i.test(text) && profile.stacks.includes('php')) return 'PHP'
  if (/\bgo\b|\bgolang\b/i.test(text) && profile.stacks.includes('go')) return 'Go'
  if (/\bjava\b|spring/i.test(text) && profile.stacks.includes('java')) return 'Java'
  if (/\bpython\b|fastapi|django|flask/i.test(text) && profile.stacks.includes('python')) return 'Python'
  if (/\brust\b|cargo|tauri/i.test(text) && profile.stacks.includes('rust')) return 'Rust'
  if (/\bflutter\b|\bdart\b/i.test(text) && profile.frameworks.includes('flutter')) return 'Flutter'
  if (/\bswift\b|\bios\b/i.test(text) && (profile.stacks.includes('ios') || profile.folderName.toLowerCase().includes('ios'))) return 'iOS'
  if (/\bandroid\b|kotlin/i.test(text) && profile.stacks.includes('android')) return 'Android'
  if (/harmony|鸿蒙|arkts/i.test(text) && profile.stacks.includes('harmony')) return 'HarmonyOS'
  return null
}

function stackScoreForRole(profile: ProjectProfile, role: StageRole, titleText: string): {
  delta: number
  reason: string | null
  softStackMismatch: boolean
} {
  const has = (tag: ProjectStackTag) => profile.stacks.includes(tag)
  switch (role) {
    case 'frontend': {
      if (has('frontend')) {
        const bonus = has('backend') ? 50 : 60
        return { delta: bonus, reason: `前端阶段匹配技术栈 (${profile.frameworks.slice(0, 3).join('/') || 'frontend'})`, softStackMismatch: false }
      }
      return { delta: -25, reason: null, softStackMismatch: true }
    }
    case 'backend': {
      if (has('backend')) {
        return { delta: 60, reason: `后端阶段匹配技术栈 (${profile.frameworks.slice(0, 3).join('/') || 'backend'})`, softStackMismatch: false }
      }
      return { delta: -25, reason: null, softStackMismatch: true }
    }
    case 'android': {
      if (has('android')) return { delta: 60, reason: 'Android 阶段匹配技术栈', softStackMismatch: false }
      if (has('mobile')) return { delta: 35, reason: '移动端技术栈匹配', softStackMismatch: false }
      return { delta: -25, reason: null, softStackMismatch: true }
    }
    case 'ios': {
      if (has('ios') || profile.folderName.toLowerCase().includes('ios')) {
        return { delta: 60, reason: 'iOS 阶段匹配技术栈', softStackMismatch: false }
      }
      if (has('mobile')) return { delta: 35, reason: '移动端技术栈匹配', softStackMismatch: false }
      return { delta: -25, reason: null, softStackMismatch: true }
    }
    case 'harmony': {
      if (has('harmony')) return { delta: 60, reason: '鸿蒙阶段匹配技术栈', softStackMismatch: false }
      return { delta: -25, reason: null, softStackMismatch: true }
    }
    case 'mobile': {
      if (has('mobile') || has('android') || has('ios') || has('harmony')) {
        return { delta: 60, reason: '移动端阶段匹配技术栈', softStackMismatch: false }
      }
      return { delta: -25, reason: null, softStackMismatch: true }
    }
    case 'desktop': {
      if (has('desktop')) return { delta: 60, reason: '桌面端阶段匹配技术栈', softStackMismatch: false }
      return { delta: -25, reason: null, softStackMismatch: true }
    }
    case 'qa':
    case 'design':
    case 'general': {
      // Infer secondary platform cue from requirement title when stage itself is generic
      if (/\bandroid\b|安卓/i.test(titleText) && has('android')) {
        return { delta: 60, reason: '需求标题匹配 Android 仓库', softStackMismatch: false }
      }
      if (/\bflutter\b/i.test(titleText) && profile.frameworks.includes('flutter')) {
        return { delta: 60, reason: '需求标题匹配 Flutter 仓库', softStackMismatch: false }
      }
      if (/鸿蒙|harmony/i.test(titleText) && has('harmony')) {
        return { delta: 60, reason: '需求标题匹配鸿蒙仓库', softStackMismatch: false }
      }
      return { delta: 0, reason: null, softStackMismatch: false }
    }
  }
}

function buildUniqueIdentifiersByProfile(
  profiles: ProjectProfile[],
  enterpriseByProjectId: Map<string, MatcherEnterpriseProject>
): Map<string, string[]> {
  // Detect generic/shared brand names (e.g. `coupert` as packageName in safari-ios-extension while
  // other repos are `coupert.com-aws`, `api.backend.coupert.com`, `coupert-flutter`).
  const allRepoNamesLower = profiles.map((p) =>
    `${p.name} ${p.folderName} ${p.gitRepoName ?? ''}`.toLowerCase()
  )
  const map = new Map<string, string[]>()

  for (const profile of profiles) {
    const ep = enterpriseByProjectId.get(profile.projectId)
    const rawIds = [
      profile.gitRepoName,
      profile.folderName,
      profile.name,
      profile.packageName,
      ep?.slug ?? null,
      ep?.name ?? null
    ]
    const ids: string[] = []
    const seen = new Set<string>()
    for (const raw of rawIds) {
      const id = raw?.trim()
      if (!id || id.length < 3) continue
      const lower = id.toLowerCase()
      if (seen.has(lower)) continue
      if (LATIN_STOPWORDS.has(lower)) continue
      // Skip a packageName/slug that appears as a brand prefix/substring inside >= 2 OTHER repos' names
      if (id === profile.packageName || id === ep?.slug) {
        const appearingInCount = allRepoNamesLower.filter((n) => n.includes(lower)).length
        if (appearingInCount >= 2 && !profile.folderName.toLowerCase().includes(lower) ? true : appearingInCount >= 2 && lower !== profile.folderName.toLowerCase()) {
          continue
        }
      }
      seen.add(lower)
      ids.push(id)
    }
    map.set(profile.projectId, ids)
  }

  return map
}

export function matchLocalProject(input: MatchLocalProjectInput): EnrichedProjectMatchResult {
  const profiles = input.localProjects
    .filter((p) => !p.archived)
    .map(scanProjectProfile)
    .filter((p): p is ProjectProfile => Boolean(p))

  if (profiles.length === 0) {
    return {
      sameRepositoryInTitleAndPrd: false,
      matchedProjectId: null,
      matchedProjectName: null,
      confidence: 'low',
      reason: '没有可用的本地项目',
      noLocalRepoReason: '尚未添加可用的本地项目目录',
      candidates: []
    }
  }

  const stageName = input.stageName ?? ''
  const titleText = input.requirementTitle ?? ''
  const prdText = input.prdContent ?? ''
  const handoffText = input.upstreamHandoffMarkdown ?? ''
  const stageRole = detectStageRole(stageName)
  const reqText = `${stageName}\n${titleText}\n${prdText}`

  const enterpriseByProjectId = new Map<string, MatcherEnterpriseProject>()
  for (const profile of profiles) {
    const ep = matchEnterpriseProjectForProfile(profile, input.enterpriseProjects)
    if (ep) enterpriseByProjectId.set(profile.projectId, ep)
  }

  const identifiersByProjectId = buildUniqueIdentifiersByProfile(profiles, enterpriseByProjectId)

  // Advisory soft missing-stack hint (never a hard veto; preserves all candidates for fast_model)
  const softMissingStackHint = detectSoftMissingStackHint({
    stageName,
    stageRole,
    requirementTitle: titleText,
    prdContent: prdText,
    profiles
  })

  // Pre-extract file path candidates & compatible handoff Git remotes
  const stagePaths = extractRelativePaths(stageName)
  const titlePrdPaths = extractRelativePaths(`${titleText}\n${prdText}`)
  const handoffPaths = extractRelativePaths(handoffText)
  const compatibleGitRefs = (input.handoffGitRefs ?? []).filter((ref) => {
    if (!ref.fromStageName) return true
    return areDisciplinesCompatible(detectStageRole(ref.fromStageName), stageRole)
  })
  const gitRefChangedFiles = compatibleGitRefs.flatMap((ref) => ref.changedFiles ?? [])
  const gitRefRemotes = new Set(
    compatibleGitRefs
      .map((ref) => (ref.gitRemote ? normalizeGitRemote(ref.gitRemote) : ''))
      .filter(Boolean)
  )

  // Single unarchived local project heuristic shortcut when no soft missing-stack warning exists
  if (profiles.length === 1 && !softMissingStackHint) {
    const solo = profiles[0]!
    const ep = enterpriseByProjectId.get(solo.projectId)
    const soloRemotes = new Set<string>()
    if (solo.normalizedGitRemote) soloRemotes.add(solo.normalizedGitRemote)
    if (ep?.gitRemote) {
      const n = normalizeGitRemote(ep.gitRemote)
      if (n) soloRemotes.add(n)
    }
    for (const alias of ep?.gitRemoteAliases ?? []) {
      const n = normalizeGitRemote(alias)
      if (n) soloRemotes.add(n)
    }
    const soloRemoteHit = Array.from(soloRemotes).some((r) => gitRefRemotes.has(r))
    const soloFileHit = Boolean(
      findExistingFileInProfile(solo, [...stagePaths, ...titlePrdPaths, ...gitRefChangedFiles, ...handoffPaths])
    )
    return {
      sameRepositoryInTitleAndPrd: false,
      matchedProjectId: solo.projectId,
      matchedProjectName: solo.name,
      confidence: 'high',
      reason: `唯一可用项目 ${solo.name}`,
      noLocalRepoReason: null,
      softMissingStackHint: null,
      hasDeterministicEvidence: soloRemoteHit || soloFileHit,
      candidates: [
        {
          projectId: solo.projectId,
          projectName: solo.name,
          folderPath: solo.folderPath,
          isGitRepo: solo.isGitRepo,
          score: 100,
          stacks: solo.stacks,
          reasons: [`唯一可用项目 ${solo.name}`]
        }
      ]
    }
  }

  // Build sibling-stage compatibility map
  const compatibleSiblingProjectIds = new Set<string>()
  for (const sib of input.siblingStageBindings ?? []) {
    if (!sib.localProjectId) continue
    const sibRole = detectStageRole(sib.stageName ?? '')
    if (areDisciplinesCompatible(sibRole, stageRole)) {
      compatibleSiblingProjectIds.add(sib.localProjectId)
    }
  }

  // Build per-project enriched domain keyword sets and document frequency (IDF-like uniqueness)
  const keywordsByProjectId = new Map<string, Set<string>>()
  const keywordDocFreq = new Map<string, number>()

  for (const profile of profiles) {
    const ep = enterpriseByProjectId.get(profile.projectId)
    const kws = new Set<string>(profile.domainKeywords)
    if (ep?.description) {
      for (const kw of extractDomainKeywords([ep.description, ep.name, ep.slug], 25)) {
        kws.add(kw)
      }
    }
    keywordsByProjectId.set(profile.projectId, kws)
    for (const kw of kws) {
      keywordDocFreq.set(kw, (keywordDocFreq.get(kw) ?? 0) + 1)
    }
  }

  // Pre-extract significant tokens from requirement title for historical binding comparison
  const reqTitleTokens = new Set(extractDomainKeywords([titleText], 20))

  type ScoredCandidate = ProjectMatchCandidate & {
    hasHardEvidence: boolean
    hasDeterministicEvidence: boolean
    hasStackMatch: boolean
    softStackMismatch: boolean
  }

  const scoredCandidates: ScoredCandidate[] = profiles.map((profile) => {
    const ep = enterpriseByProjectId.get(profile.projectId)
    const ids = identifiersByProjectId.get(profile.projectId) ?? []
    let rawScore = 0
    let hasHardEvidence = false
    let hasDeterministicEvidence = false
    const reasons: string[] = []

    // 1. Exact Git remote match from compatible handoff gitRefs (+100, deterministic hard evidence)
    const profileRemotes = new Set<string>()
    if (profile.normalizedGitRemote) profileRemotes.add(profile.normalizedGitRemote)
    if (ep?.gitRemote) {
      const n = normalizeGitRemote(ep.gitRemote)
      if (n) profileRemotes.add(n)
    }
    for (const alias of ep?.gitRemoteAliases ?? []) {
      const n = normalizeGitRemote(alias)
      if (n) profileRemotes.add(n)
    }
    const matchedRemote = Array.from(profileRemotes).find((r) => gitRefRemotes.has(r))
    if (matchedRemote) {
      rawScore += 100
      hasHardEvidence = true
      hasDeterministicEvidence = true
      reasons.push(`交接 Git 仓库 ${profile.gitRepoName || profile.name}`)
    }

    // 2. Stage-role & tech-stack soft disambiguation (+60 / -25; never hard-vetoes other signals)
    const stackEval = stackScoreForRole(profile, stageRole, titleText)
    rawScore += stackEval.delta
    if (stackEval.reason) reasons.push(stackEval.reason)

    // Language specificity bonus (+15, soft signal)
    const langHit = projectMatchesLanguageHint(profile, reqText)
    if (langHit) {
      rawScore += 15
      reasons.push(`语言技术栈 ${langHit}`)
    }

    // 3. Verified real relative file path on disk (+85, deterministic hard evidence)
    const directFileHit = findExistingFileInProfile(profile, [...stagePaths, ...titlePrdPaths, ...gitRefChangedFiles])
    const handoffFileHit = !directFileHit ? findExistingFileInProfile(profile, handoffPaths) : null
    if (directFileHit) {
      rawScore += 85
      hasHardEvidence = true
      hasDeterministicEvidence = true
      reasons.push(`代码路径 ${directFileHit}`)
    } else if (handoffFileHit) {
      // Avoid binding e.g. a frontend stage to a backend repo just because upstream handoff listed backend files.
      if (!stackEval.softStackMismatch) {
        rawScore += 85
        hasHardEvidence = true
        hasDeterministicEvidence = true
        reasons.push(`上游交接代码路径 ${handoffFileHit}`)
      } else {
        rawScore += 20
        reasons.push(`上游引用路径 ${handoffFileHit}`)
      }
    }

    // 4. Exact case-insensitive repo / folder / package / enterprise slug identifier hit (heuristic strong signal)
    const stageIdHit = ids.find((id) => textContainsIdentifier(stageName, id))
    const reqIdHit = !stageIdHit ? ids.find((id) => textContainsIdentifier(`${titleText}\n${prdText}`, id)) : null
    const handoffIdHit = !stageIdHit && !reqIdHit ? ids.find((id) => textContainsIdentifier(handoffText, id)) : null

    if (stageIdHit) {
      rawScore += 90
      hasHardEvidence = true
      reasons.push(`阶段匹配项目标识 ${stageIdHit}`)
    } else if (reqIdHit) {
      rawScore += 75
      hasHardEvidence = true
      reasons.push(`需求匹配项目标识 ${reqIdHit}`)
    } else if (handoffIdHit && !stackEval.softStackMismatch) {
      rawScore += 45
      reasons.push(`上游交接提及项目 ${handoffIdHit}`)
    }

    // 5. Sibling stage binding continuity (e.g. 后端开发 -> 自测交付)
    if (compatibleSiblingProjectIds.size === 1 && compatibleSiblingProjectIds.has(profile.projectId)) {
      if (stageRole === 'qa') {
        rawScore += 85
        hasHardEvidence = true
        reasons.push(`沿用同需求前置阶段项目 ${profile.name}`)
      } else if (!stackEval.softStackMismatch) {
        rawScore += 55
        reasons.push(`同需求兼容阶段已绑定 ${profile.name}`)
      }
    }

    // 6. Admin-curated knowledgeTerms linked to this enterprise/local project (+40..+50)
    const matchedTerms: string[] = []
    for (const term of input.knowledgeTerms ?? []) {
      const linked =
        (ep && term.projectIds?.includes(ep.id)) ||
        term.projectIds?.includes(profile.projectId)
      if (!linked) continue
      const labels = [term.name, ...(term.aliases ?? [])].filter(Boolean)
      const hitLabel = labels.find((label) => textContainsTerm(reqText, label))
      if (hitLabel) {
        matchedTerms.push(term.name)
      }
    }
    if (matchedTerms.length > 0) {
      const termBonus = Math.min(50, 35 + matchedTerms.length * 10)
      rawScore += termBonus
      reasons.push(`业务领域词条 ${matchedTerms.slice(0, 2).join('、')}`)
    }

    // 7. Discriminative domain keyword overlap (docSummary / CLAUDE.md / AGENTS.md / enterprise description / instructions)
    const projKeywords = keywordsByProjectId.get(profile.projectId) ?? new Set<string>()
    let uniqueOverlapScore = 0
    let sharedOverlapScore = 0
    const matchedDomainTerms: string[] = []
    for (const kw of projKeywords) {
      if (!textContainsTerm(reqText, kw)) continue
      const freq = keywordDocFreq.get(kw) ?? 1
      if (freq === 1) {
        uniqueOverlapScore += 18
        matchedDomainTerms.push(kw)
      } else if (freq === 2 && profiles.length >= 3) {
        sharedOverlapScore += 8
        matchedDomainTerms.push(kw)
      } else {
        sharedOverlapScore += 3
      }
    }
    const domainScore = Math.min(45, uniqueOverlapScore) + Math.min(12, sharedOverlapScore)
    if (domainScore > 0) {
      const cappedDomain = Math.min(50, domainScore)
      rawScore += cappedDomain
      if (matchedDomainTerms.length > 0) {
        reasons.push(`领域关键词 ${matchedDomainTerms.slice(0, 3).join('/')}`)
      }
    }

    // 8. Historical binding similarity hint (+15..+25)
    if (reqTitleTokens.size > 0 && input.historicalBindings?.length) {
      let bestOverlap = 0
      let matchedHistoryCode: string | null = null
      for (const hist of input.historicalBindings) {
        if (hist.localProjectId !== profile.projectId) continue
        const histTokens = extractDomainKeywords([hist.requirementTitle], 20)
        let overlap = 0
        for (const t of histTokens) {
          if (reqTitleTokens.has(t)) overlap += 1
        }
        if (overlap > bestOverlap) {
          bestOverlap = overlap
          matchedHistoryCode = hist.requirementCode || hist.requirementTitle.slice(0, 18)
        }
      }
      if (bestOverlap >= 2) {
        const histBonus = Math.min(25, 10 + bestOverlap * 5)
        rawScore += histBonus
        reasons.push(`历史相似需求 (${matchedHistoryCode})`)
      }
    }

    const finalScore = Math.max(0, rawScore)
    return {
      projectId: profile.projectId,
      projectName: profile.name,
      folderPath: profile.folderPath,
      isGitRepo: profile.isGitRepo,
      score: finalScore,
      stacks: profile.stacks,
      reasons,
      hasHardEvidence,
      hasDeterministicEvidence,
      hasStackMatch: stackEval.delta > 0,
      softStackMismatch: stackEval.softStackMismatch
    }
  }).sort(
    (a, b) =>
      b.score - a.score ||
      Number(a.softStackMismatch) - Number(b.softStackMismatch) ||
      a.projectName.localeCompare(b.projectName)
  )

  const candidates: ProjectMatchCandidate[] = scoredCandidates.map(
    ({ hasHardEvidence: _h, hasDeterministicEvidence: _d, hasStackMatch: _s, softStackMismatch: _c, ...rest }) => rest
  )

  const best = scoredCandidates[0]
  const second = scoredCandidates[1]
  const margin = best ? best.score - (second?.score ?? 0) : 0

  let confidence: 'high' | 'medium' | 'low' = 'low'
  let matchedProjectId: string | null = null
  let matchedProjectName: string | null = null
  let reason = softMissingStackHint || '未找到明确的项目标识或代码路径'

  if (best && best.score > 0) {
    const canClaimHeuristicHigh = !softMissingStackHint || best.hasDeterministicEvidence
    const strongHigh =
      canClaimHeuristicHigh &&
      best.score >= 60 &&
      (best.hasHardEvidence
        ? margin >= 25
        : best.hasStackMatch && margin >= 35 && (!second || second.score < 35)
          ? true
          : best.score >= 80 && margin >= 30)

    if (strongHigh) {
      confidence = 'high'
      matchedProjectId = best.projectId
      matchedProjectName = best.projectName
      reason = best.reasons.slice(0, 3).join(' · ') || `匹配项目 ${best.projectName}`
    } else if (best.score >= 30 && (!second || margin >= 10)) {
      // Clear leader but insufficient margin / soft missing-stack hint -> medium suggestion (escalate to fast_model)
      confidence = 'medium'
      matchedProjectId = best.projectId
      matchedProjectName = best.projectName
      reason = best.reasons.slice(0, 3).join(' · ') || `候选项目 ${best.projectName}（建议确认）`
    } else if (best.score > 0 && second && margin < 10) {
      // Multiple same-stack / close candidates -> anti-false-positive guard!
      confidence = 'low'
      matchedProjectId = null
      matchedProjectName = null
      reason = softMissingStackHint || '多个本地项目符合相近线索，需进一步确认目标仓库'
    }
  }

  const matchedProfile = matchedProjectId ? profiles.find((p) => p.projectId === matchedProjectId) : undefined
  const matchedIds = matchedProfile ? (identifiersByProjectId.get(matchedProfile.projectId) ?? []) : []
  const sameRepositoryInTitleAndPrd = Boolean(
    matchedProfile &&
      matchedIds.some((id) => textContainsIdentifier(titleText, id) && textContainsIdentifier(prdText, id))
  )

  return {
    sameRepositoryInTitleAndPrd,
    matchedProjectId,
    matchedProjectName,
    confidence,
    reason,
    noLocalRepoReason: matchedProjectId ? null : softMissingStackHint,
    softMissingStackHint,
    hasDeterministicEvidence: Boolean(matchedProjectId && best?.hasDeterministicEvidence),
    candidates
  }
}

export async function autoMatchAndEnsureWorktree(
  input: EnrichedAutoMatchAndEnsureInput,
  deps: {
    projectStore: ProjectStore
    worktreeManager: WorktreeManager
    recommendTier2?: (
      input: EnrichedAutoMatchAndEnsureInput,
      tier1: EnrichedProjectMatchResult
    ) => Promise<AutoMatchTier2Recommendation | null>
  }
): Promise<EnrichedAutoMatchAndEnsureResult> {
  const dedupeKey = `${input.spaceKey ?? 'default'}::${input.requirementId}::${input.stageId}`
  const existingInFlight = inFlightAutoMatch.get(dedupeKey)
  if (existingInFlight && !input.forceRematch) {
    return existingInFlight
  }

  const run = autoMatchAndEnsureInternal(input, deps).finally(() => {
    if (inFlightAutoMatch.get(dedupeKey) === run) inFlightAutoMatch.delete(dedupeKey)
  })
  inFlightAutoMatch.set(dedupeKey, run)
  return run
}

async function autoMatchAndEnsureInternal(
  input: EnrichedAutoMatchAndEnsureInput,
  deps: {
    projectStore: ProjectStore
    worktreeManager: WorktreeManager
    recommendTier2?: (
      input: EnrichedAutoMatchAndEnsureInput,
      tier1: EnrichedProjectMatchResult
    ) => Promise<AutoMatchTier2Recommendation | null>
  }
): Promise<EnrichedAutoMatchAndEnsureResult> {
  const { projectStore, worktreeManager } = deps
  await projectStore.init()
  await worktreeManager.init()

  const spaceKey = input.spaceKey?.trim() || null
  const projects = (await projectStore.list(spaceKey ?? undefined)).filter((p) => !p.archived)
  const bindings = await worktreeManager.getStageBindings(spaceKey)
  const previous = bindings[input.stageId]
  const pinned =
    !input.forceRematch &&
    previous?.requirementId === input.requirementId &&
    previous.source !== 'auto'

  const tier1 = pinned ? null : matchLocalProject({ ...input, localProjects: projects })

  let resolvedProjectId: string | null = pinned ? previous.localProjectId : null
  let resolvedConfidence: 'high' | 'medium' | 'low' = tier1?.confidence ?? 'high'
  let resolvedReason: string = tier1?.reason ?? (resolvedProjectId ? '沿用当前阶段的项目绑定' : '已选择纯讨论')
  let noLocalRepoReason: string | null = tier1?.noLocalRepoReason ?? null
  let fallbackReason: string | null = null
  let suggestion: StageProjectSuggestion | null = null
  let didAutoMatch = false

  if (!pinned && tier1) {
    const canShortCircuitTier2 =
      tier1.confidence === 'high' &&
      Boolean(tier1.matchedProjectId) &&
      (Boolean(tier1.hasDeterministicEvidence) || !deps.recommendTier2)

    if (canShortCircuitTier2 && tier1.matchedProjectId) {
      resolvedProjectId = tier1.matchedProjectId
      resolvedConfidence = 'high'
      resolvedReason = tier1.reason
      didAutoMatch = true
    } else if (projects.length >= 1 && deps.recommendTier2) {
      // Escalate non-deterministic heuristic cases to Tier 2 fast_model semantic router;
      // gracefully degrade to heuristic match only if Tier 2 fails/times out.
      const tier2 = await deps.recommendTier2(input, tier1).catch((err) => ({
        recommendedProjectId: tier1.matchedProjectId,
        confidence: tier1.confidence,
        reason: tier1.reason,
        noLocalRepoReason: tier1.noLocalRepoReason ?? null,
        fallbackReason: err instanceof Error ? err.message : 'tier2_failed',
        source: 'heuristic_fallback' as const
      }))

      if (
        tier2 &&
        tier2.confidence === 'high' &&
        tier2.recommendedProjectId &&
        projects.some((p) => p.id === tier2.recommendedProjectId)
      ) {
        resolvedProjectId = tier2.recommendedProjectId
        resolvedConfidence = 'high'
        resolvedReason = tier2.reason
        noLocalRepoReason = null
        fallbackReason = tier2.fallbackReason ?? null
        didAutoMatch = true
      } else {
        const tier2RecId =
          tier2?.recommendedProjectId && projects.some((p) => p.id === tier2.recommendedProjectId)
            ? tier2.recommendedProjectId
            : null
        const tier2MadeSemanticDecision = tier2?.source === 'fast_model'
        const effectiveRecId = tier2MadeSemanticDecision
          ? tier2RecId
          : (tier2RecId ?? (tier1.confidence === 'medium' ? tier1.matchedProjectId : null))
        const effectiveRecProject = effectiveRecId ? projects.find((p) => p.id === effectiveRecId) ?? null : null
        const effectiveConfidence: 'medium' | 'low' =
          tier2?.confidence === 'medium' && tier2RecId
            ? 'medium'
            : !tier2MadeSemanticDecision && tier1.confidence === 'medium' && effectiveRecId
              ? 'medium'
              : 'low'
        resolvedConfidence = effectiveConfidence
        resolvedReason = tier2?.reason || tier1.reason
        noLocalRepoReason = tier2MadeSemanticDecision
          ? (tier2?.noLocalRepoReason ?? null)
          : (tier2?.noLocalRepoReason ?? tier1.noLocalRepoReason ?? null)
        fallbackReason = tier2?.fallbackReason ?? null

        const candidateIds = Array.from(
          new Set([
            ...(effectiveRecId ? [effectiveRecId] : []),
            ...tier1.candidates.filter((c) => c.score > 0).map((c) => c.projectId)
          ])
        ).slice(0, 4)

        if (effectiveRecId || noLocalRepoReason || fallbackReason || candidateIds.length > 0) {
          const savedSuggestions = await worktreeManager.setStageSuggestion({
            stageId: input.stageId,
            requirementId: input.requirementId,
            spaceKey,
            recommendedProjectId: effectiveRecId,
            recommendedProjectName: effectiveRecProject?.name ?? null,
            candidateProjectIds: candidateIds,
            confidence: effectiveConfidence,
            reason: resolvedReason,
            noLocalRepoReason,
            fallbackReason,
            source: tier2?.source === 'fast_model' ? 'fast_model' : 'heuristic'
          })
          suggestion = savedSuggestions[input.stageId] ?? null
        }
      }
    } else {
      // Tier 1 non-high without Tier 2 callback: persist non-binding suggestion when useful
      const effectiveRecId = tier1.confidence === 'medium' ? tier1.matchedProjectId : null
      const effectiveRecProject = effectiveRecId ? projects.find((p) => p.id === effectiveRecId) ?? null : null
      const candidateIds = tier1.candidates
        .filter((c) => c.score > 0)
        .map((c) => c.projectId)
        .slice(0, 4)

      if (effectiveRecId || noLocalRepoReason || candidateIds.length > 0) {
        const savedSuggestions = await worktreeManager.setStageSuggestion({
          stageId: input.stageId,
          requirementId: input.requirementId,
          spaceKey,
          recommendedProjectId: effectiveRecId,
          recommendedProjectName: effectiveRecProject?.name ?? null,
          candidateProjectIds: candidateIds,
          confidence: tier1.confidence === 'medium' ? 'medium' : 'low',
          reason: resolvedReason,
          noLocalRepoReason,
          source: 'heuristic'
        })
        suggestion = savedSuggestions[input.stageId] ?? null
      }
    }
  }

  const project = resolvedProjectId ? projects.find((p) => p.id === resolvedProjectId) : undefined
  const result: EnrichedAutoMatchAndEnsureResult = {
    matched: false,
    source: pinned ? previous.source ?? 'manual' : 'none',
    projectId: null,
    projectName: null,
    confidence: resolvedConfidence,
    reason: resolvedReason,
    candidates: tier1?.candidates ?? [],
    worktree: null,
    bindings,
    binding: previous ?? null,
    suggestion,
    noLocalRepoReason,
    fallbackReason
  }

  if (!resolvedProjectId) return result
  if (!project?.folderPath || !scanProjectProfile(project)) {
    return { ...result, reason: '原项目目录不可用，请重新选择本地项目' }
  }

  // Defer eager git worktree creation when requested (e.g. pending stages not started yet).
  const worktree =
    input.deferWorktree && !pinned
      ? null
      : await worktreeManager.ensureWorktree({
          requirementId: input.requirementId,
          requirementCode: input.requirementCode,
          projectId: project.id,
          projectName: project.name,
          projectFolderPath: project.folderPath,
          worktreeSetup: project.worktreeSetup ?? null
        })

  if (
    didAutoMatch &&
    (previous?.localProjectId !== project.id ||
      previous.source !== 'auto' ||
      previous.matchConfidence !== resolvedConfidence ||
      previous.matchReason !== resolvedReason)
  ) {
    result.bindings = await worktreeManager.setStageBinding(input.stageId, input.requirementId, project.id, {
      source: 'auto',
      matchConfidence: resolvedConfidence,
      matchReason: resolvedReason,
      spaceKey,
      expectedBinding: previous ?? null
    })
  } else {
    result.bindings = await worktreeManager.getStageBindings(spaceKey)
  }

  result.binding = result.bindings[input.stageId] ?? null
  if (result.binding?.localProjectId !== project.id) return result
  return {
    ...result,
    matched: true,
    source: result.binding.source ?? 'manual',
    projectId: project.id,
    projectName: project.name,
    worktree,
    suggestion: null,
    noLocalRepoReason: null
  }
}
