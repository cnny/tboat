#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, globSync, mkdtempSync, readFileSync, renameSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseEnv } from 'node:util'
import metadata from '../package.json' with { type: 'json' }

if (process.platform !== 'darwin') throw new Error('此安装脚本仅支持 macOS。')

const root = path.resolve(import.meta.dirname, '../../..')
process.chdir(root)
const { productName, version } = metadata
const installed = `/Applications/${productName}.app`
const appId = 'com.tboat.desktop'
const computerHelperAppName = 'TBoat Computer Use.app'
const computerHelperAppId = 'com.tboat.desktop.computer-use'
const run = (command, ...args) => execFileSync(command, args, { stdio: 'inherit' })
const output = (command, ...args) => execFileSync(command, args, { encoding: 'utf8' })

// Pin the public certificate fingerprint locally. Never fall back to ad-hoc signing.
const local = existsSync('.env.local') ? parseEnv(readFileSync('.env.local', 'utf8')) : {}
const identity = local.TBOAT_MAC_SIGN_IDENTITY?.toUpperCase()
if (!identity || !/^[0-9A-F]{40}$/.test(identity)) {
  throw new Error('请在项目根目录 .env.local 中将 TBOAT_MAC_SIGN_IDENTITY 设为 Apple Development 证书的完整 SHA-1 指纹。')
}
const identities = output('/usr/bin/security', 'find-identity', '-v', '-p', 'codesigning')
if (!identities.includes(`${identity} "Apple Development:`)) {
  throw new Error(`未找到有效的 Apple Development 签名身份 ${identity.slice(0, 8)}，请检查证书及配套私钥。`)
}

for (const target of ['protocol', 'connector', 'desktop']) run('npm', 'run', `build:${target}`)

const stage = mkdtempSync(path.join(tmpdir(), 'tboat-install-'))
const bundle = path.join(stage, `${productName}.app`)
const contents = path.join(bundle, 'Contents')
const resources = path.join(contents, 'Resources')
const app = path.join(resources, 'app')
const modules = path.join(app, 'node_modules')
const copy = (from, to) => cpSync(from, to, { recursive: true, verbatimSymlinks: true })
const copyDist = (from, to) =>
  cpSync(from, to, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (src) => !src.endsWith('.d.ts') && !src.endsWith('.d.ts.map') && !src.endsWith('.map')
  })

// The development bundle links Resources/app to the checkout. Ship a standalone copy.
const dev = `build/${productName}.app/Contents`
for (const name of ['Frameworks', 'MacOS', 'Info.plist']) copy(`${dev}/${name}`, path.join(contents, name))
for (const [key, value] of Object.entries({
  CFBundleIdentifier: appId,
  CFBundleShortVersionString: version,
  CFBundleVersion: version,
  NSAccessibilityUsageDescription:
    'TBoat uses Accessibility access to inspect and interact with local macOS application windows when Computer Use is enabled.',
  NSScreenCaptureUsageDescription:
    'TBoat uses Screen Recording access to capture window screenshots for local macOS application automation when Computer Use is enabled.'
})) {
  run('/usr/bin/plutil', '-replace', key, '-string', value, path.join(contents, 'Info.plist'))
}
copy(`${dev}/Resources/${productName}.icns`, path.join(resources, `${productName}.icns`))
const computerHelperSource = path.join('apps/desktop/build', computerHelperAppName)
const computerHelperDest = path.join(resources, computerHelperAppName)
if (!existsSync(computerHelperSource)) {
  throw new Error(`缺少 Computer Use 辅助应用 ${computerHelperSource}，请确认 build:computer-helper 已成功执行。`)
}
copy(computerHelperSource, computerHelperDest)
for (const file of ['LICENSE', 'LICENSES.chromium.html']) copy(`node_modules/electron/dist/${file}`, path.join(resources, file))
copy('apps/desktop/build/icon.png', path.join(app, 'build/icon.png'))
for (const [source, dest] of [
  ['apps/desktop', app],
  ['apps/connector', path.join(modules, '@tboat/connector')],
  ['packages/protocol', path.join(modules, '@tboat/protocol')]
]) {
  copy(`${source}/package.json`, path.join(dest, 'package.json'))
  copyDist(`${source}/dist`, path.join(dest, 'dist'))
}
for (const name of ['zod', 'zod-to-json-schema']) copy(`node_modules/${name}`, path.join(modules, name))

// Sign nested Electron binaries first, then their containers and the app.
const frameworks = path.join(contents, 'Frameworks')
function sign(file) {
  run('/usr/bin/codesign', '--force', '--sign', identity, '--timestamp=none', file)
}
for (const pattern of ['*.framework/Versions/A/Helpers/*', '*.framework/Versions/A/Libraries/*.dylib',
  'Squirrel.framework/Versions/A/Resources/ShipIt', '*.framework', '*.app']) {
  for (const file of globSync(pattern, { cwd: frameworks })) sign(path.join(frameworks, file))
}
// Inside-out signing: sign nested Computer Use helper bundle BEFORE signing outer TBoat.app!
sign(computerHelperDest)
run('/usr/bin/codesign', '--verify', '--deep', '--strict', computerHelperDest)
run(
  '/usr/bin/codesign',
  '--verify',
  `-R=identifier "${computerHelperAppId}" and certificate leaf = H"${identity}"`,
  computerHelperDest
)
sign(bundle)
run('/usr/bin/codesign', '--verify', '--deep', '--strict', bundle)
run('/usr/bin/codesign', '--verify', `-R=identifier "${appId}" and certificate leaf = H"${identity}"`, bundle)

const executable = `${installed}/Contents/MacOS/${productName}`
function installedPid() {
  const row = output('/bin/ps', '-axo', 'pid=,comm=').split('\n').find(line => line.trimEnd().endsWith(' ' + executable))
  return row ? Number.parseInt(row, 10) : null
}
const pid = installedPid()
if (pid) {
  const data = path.join(homedir(), '.tboat-desktop')
  for (const pattern of ['workspaces/personal/sessions/*.json', 'workspaces/enterprise/*/members/*/sessions/*.json']) {
    for (const file of globSync(pattern, { cwd: data })) {
      const session = JSON.parse(readFileSync(path.join(data, file), 'utf8'))
      if (session.status === 'running' || session.status === 'waiting_approval' || session.queuedMessages?.length) {
        throw new Error('TBoat 有运行中、待审批或排队的会话，已保留当前应用。')
      }
    }
  }
  // The desktop main process handles SIGTERM with performGracefulQuit.
  process.kill(pid, 'SIGTERM')
  const deadline = Date.now() + 20_000
  while (installedPid()) {
    if (Date.now() >= deadline) throw new Error('TBoat 尚未退出，已保留当前应用。')
    await delay(250)
  }
}

const previous = path.join(stage, 'previous.app')
if (existsSync(installed)) renameSync(installed, previous)
try {
  renameSync(bundle, installed)
  run('/usr/bin/open', installed)
} catch (error) {
  if (existsSync(installed)) renameSync(installed, bundle)
  if (existsSync(previous)) renameSync(previous, installed)
  throw error
}
console.log(`已安装并启动 ${installed}，签名 Apple Development ${identity.slice(0, 8)}`)
if (existsSync(previous)) console.log(`旧版保留在 ${previous}`)
