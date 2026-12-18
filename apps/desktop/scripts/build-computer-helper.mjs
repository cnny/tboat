#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import path from 'node:path'
import { parseEnv } from 'node:util'

if (process.platform !== 'darwin') {
  process.exit(0)
}

const argv = process.argv.slice(2)
const force = argv.includes('--force')
const allowAdhoc = argv.includes('--allow-adhoc')

function parseArchArg() {
  let rawArch = null
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--arch') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --arch (expected arm64, x64, x86_64, or universal).')
      }
      rawArch = argv[i + 1]
      i += 1
    } else if (arg.startsWith('--arch=')) {
      rawArch = arg.slice('--arch='.length)
    }
  }
  const normalized = (rawArch || process.env.npm_config_arch || process.arch).trim().toLowerCase()
  switch (normalized) {
    case 'arm64':
      return { archLabel: 'arm64', targetArches: ['arm64'] }
    case 'x64':
    case 'x86_64':
      return { archLabel: 'x86_64', targetArches: ['x86_64'] }
    case 'universal':
      return { archLabel: 'universal', targetArches: ['arm64', 'x86_64'] }
    default:
      throw new Error(
        `Unsupported --arch '${normalized}'. Expected 'arm64', 'x64', 'x86_64', or 'universal'.`
      )
  }
}

const scriptPath = import.meta.filename
const desktopDir = path.resolve(import.meta.dirname, '..')
const repoRoot = path.resolve(desktopDir, '../..')
const pkg = JSON.parse(readFileSync(path.join(desktopDir, 'package.json'), 'utf8'))
const version = typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '1.0.0'

const BUNDLE_ID = 'com.tboat.desktop.computer-use'
const BUNDLE_NAME = 'TBoat Computer Use'
const EXECUTABLE_NAME = 'tboat-computer-use-macos'
const MIN_MACOS_VERSION = '13.4'

const { archLabel, targetArches } = parseArchArg()

const swiftDir = path.join(desktopDir, 'native', 'computer-use-macos')
const buildDir = path.join(desktopDir, 'build')
const bundleDir = path.join(buildDir, `${BUNDLE_NAME}.app`)
const contentsDir = path.join(bundleDir, 'Contents')
const macosDir = path.join(contentsDir, 'MacOS')
const resourcesDir = path.join(contentsDir, 'Resources')
const binaryPath = path.join(macosDir, EXECUTABLE_NAME)
const infoPlistPath = path.join(contentsDir, 'Info.plist')
const iconSourcePath = path.join(buildDir, 'icon.icns')
const iconDestPath = path.join(resourcesDir, 'TBoat.icns')
const codeSignaturePath = path.join(contentsDir, '_CodeSignature', 'CodeResources')
const stampPath = path.join(buildDir, '.computer-helper-stamp.json')

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function readOutput(command, args) {
  return execFileSync(command, args, { encoding: 'utf8' })
}

function run(command, args) {
  execFileSync(command, args, { stdio: 'inherit' })
}

function verifyBundleSignatureSilent(targetBundlePath) {
  try {
    execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', targetBundlePath], {
      stdio: 'ignore'
    })
    return true
  } catch {
    return false
  }
}

function resolveSigningConfig() {
  const envLocalPath = path.join(repoRoot, '.env.local')
  const localEnv = existsSync(envLocalPath) ? parseEnv(readFileSync(envLocalPath, 'utf8')) : {}

  // process.env always takes precedence over .env.local so CI/release overrides work reliably.
  const envIdentity = (process.env.TBOAT_MAC_SIGN_IDENTITY || '').trim()
  const fileIdentity = (localEnv.TBOAT_MAC_SIGN_IDENTITY || '').trim()
  const rawIdentity = (envIdentity || fileIdentity).toUpperCase()
  const identitySource = envIdentity
    ? 'process.env.TBOAT_MAC_SIGN_IDENTITY'
    : fileIdentity
      ? '.env.local (TBOAT_MAC_SIGN_IDENTITY)'
      : null

  const adhocConfig = {
    mode: 'ad-hoc',
    label: 'ad-hoc (-)',
    buildArgs: (targetBundlePath) => [
      '--force',
      '--sign',
      '-',
      '--identifier',
      BUNDLE_ID,
      targetBundlePath
    ]
  }

  if (!rawIdentity) {
    return adhocConfig
  }

  if (!/^[0-9A-F]{40}$/.test(rawIdentity)) {
    const msg = `Invalid signing identity in ${identitySource}: '${rawIdentity}' (expected 40-character uppercase SHA-1 fingerprint).`
    if (allowAdhoc) {
      console.warn(`[computer-helper] Warning: ${msg} Falling back to ad-hoc signing (--allow-adhoc).`)
      return adhocConfig
    }
    throw new Error(`${msg} Fix the identity or pass --allow-adhoc explicitly.`)
  }

  let identities
  try {
    identities = readOutput('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning'])
  } catch (err) {
    const msg = `Failed to query macOS Keychain for signing identity ${rawIdentity} (from ${identitySource}): ${err?.message || err}`
    if (allowAdhoc) {
      console.warn(`[computer-helper] Warning: ${msg} Falling back to ad-hoc signing (--allow-adhoc).`)
      return adhocConfig
    }
    throw new Error(`${msg} Unlock the Keychain or pass --allow-adhoc explicitly.`)
  }

  if (identities.includes(`${rawIdentity} "Developer ID Application:`)) {
    return {
      mode: `developer-id:${rawIdentity}`,
      label: `Developer ID (${rawIdentity.slice(0, 8)})`,
      buildArgs: (targetBundlePath) => [
        '--force',
        '--sign',
        rawIdentity,
        '--timestamp',
        '--options',
        'runtime',
        targetBundlePath
      ]
    }
  }

  if (identities.includes(`${rawIdentity} "`)) {
    return {
      mode: `apple-dev:${rawIdentity}`,
      label: `Apple Development (${rawIdentity.slice(0, 8)})`,
      buildArgs: (targetBundlePath) => [
        '--force',
        '--sign',
        rawIdentity,
        '--timestamp=none',
        targetBundlePath
      ]
    }
  }

  const missingMsg = `Configured signing identity ${rawIdentity} (from ${identitySource}) was not found among valid codesigning identities in Keychain.`
  if (allowAdhoc) {
    console.warn(`[computer-helper] Warning: ${missingMsg} Falling back to ad-hoc signing (--allow-adhoc).`)
    return adhocConfig
  }
  throw new Error(`${missingMsg} Install/unlock the certificate or pass --allow-adhoc explicitly.`)
}

if (!existsSync(swiftDir)) {
  throw new Error(`Swift source directory not found: ${swiftDir}`)
}

const swiftFiles = readdirSync(swiftDir)
  .filter((name) => name.endsWith('.swift'))
  .sort()
  .map((name) => path.join(swiftDir, name))

if (swiftFiles.length === 0) {
  throw new Error(`No Swift source files found in ${swiftDir}`)
}

const hasIcon = existsSync(iconSourcePath)
const signing = resolveSigningConfig()
const currentStamp = {
  arch: archLabel,
  targetArches,
  minMacosVersion: MIN_MACOS_VERSION,
  version,
  signMode: signing.mode,
  hasIcon,
  scriptSha256: sha256File(scriptPath),
  iconSha256: hasIcon ? sha256File(iconSourcePath) : null,
  swiftFiles: swiftFiles.map((file) => ({
    name: path.basename(file),
    sha256: sha256File(file)
  }))
}

if (
  !force &&
  existsSync(binaryPath) &&
  existsSync(infoPlistPath) &&
  existsSync(codeSignaturePath) &&
  existsSync(stampPath) &&
  (!hasIcon || existsSync(iconDestPath))
) {
  try {
    const prevStamp = JSON.parse(readFileSync(stampPath, 'utf8'))
    if (
      JSON.stringify(prevStamp) === JSON.stringify(currentStamp) &&
      verifyBundleSignatureSilent(bundleDir)
    ) {
      console.log(`[computer-helper] Up to date (${BUNDLE_NAME}.app, ${archLabel}, ${signing.label})`)
      process.exit(0)
    }
  } catch {
    // Recompile on corrupt stamp.
  }
}

console.log(
  `[computer-helper] Compiling ${swiftFiles.length} Swift files for ${archLabel} (macOS ${MIN_MACOS_VERSION}+)...`
)

mkdirSync(buildDir, { recursive: true })

const stagingBundleDir = path.join(buildDir, `.${BUNDLE_NAME}.app.staging-${process.pid}`)
const backupBundleDir = path.join(buildDir, `.${BUNDLE_NAME}.app.backup-${process.pid}`)
const stagingContentsDir = path.join(stagingBundleDir, 'Contents')
const stagingMacosDir = path.join(stagingContentsDir, 'MacOS')
const stagingResourcesDir = path.join(stagingContentsDir, 'Resources')
const stagingBinaryPath = path.join(stagingMacosDir, EXECUTABLE_NAME)
const stagingInfoPlistPath = path.join(stagingContentsDir, 'Info.plist')
const stagingIconDestPath = path.join(stagingResourcesDir, 'TBoat.icns')

const frameworks = [
  'Foundation',
  'AppKit',
  'ApplicationServices',
  'CoreGraphics',
  'QuartzCore',
  'Carbon',
  'ScreenCaptureKit',
  'ImageIO',
  'UniformTypeIdentifiers',
  'Security'
]

const xmlEscape = (str) =>
  String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')

const iconPlistEntry = hasIcon
  ? `  <key>CFBundleIconFile</key>\n  <string>TBoat.icns</string>\n`
  : ''

const infoPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>${xmlEscape(BUNDLE_NAME)}</string>
  <key>CFBundleExecutable</key>
  <string>${xmlEscape(EXECUTABLE_NAME)}</string>
${iconPlistEntry}  <key>CFBundleIdentifier</key>
  <string>${xmlEscape(BUNDLE_ID)}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${xmlEscape(BUNDLE_NAME)}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${xmlEscape(version)}</string>
  <key>CFBundleVersion</key>
  <string>${xmlEscape(version)}</string>
  <key>LSMinimumSystemVersion</key>
  <string>${xmlEscape(MIN_MACOS_VERSION)}</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSAccessibilityUsageDescription</key>
  <string>TBoat Computer Use needs Accessibility access to inspect application UI trees and interact with desktop windows.</string>
  <key>NSScreenCaptureUsageDescription</key>
  <string>TBoat Computer Use needs Screen Recording access to capture application window screenshots.</string>
</dict>
</plist>
`

rmSync(stagingBundleDir, { recursive: true, force: true })
rmSync(backupBundleDir, { recursive: true, force: true })

try {
  mkdirSync(stagingMacosDir, { recursive: true })
  mkdirSync(stagingResourcesDir, { recursive: true })

  if (targetArches.length === 1) {
    const targetTriple = `${targetArches[0]}-apple-macosx${MIN_MACOS_VERSION}`
    const swiftcArgs = [
      '-swift-version', '5',
      '-O',
      '-parse-as-library',
      '-target', targetTriple,
      '-o', stagingBinaryPath,
      ...swiftFiles,
      ...frameworks.flatMap((fw) => ['-framework', fw])
    ]
    run('/usr/bin/swiftc', swiftcArgs)
  } else {
    const slicePaths = []
    for (const sliceArch of targetArches) {
      const targetTriple = `${sliceArch}-apple-macosx${MIN_MACOS_VERSION}`
      const slicePath = `${stagingBinaryPath}.${sliceArch}`
      const swiftcArgs = [
        '-swift-version', '5',
        '-O',
        '-parse-as-library',
        '-target', targetTriple,
        '-o', slicePath,
        ...swiftFiles,
        ...frameworks.flatMap((fw) => ['-framework', fw])
      ]
      run('/usr/bin/swiftc', swiftcArgs)
      slicePaths.push(slicePath)
    }
    run('/usr/bin/lipo', ['-create', '-output', stagingBinaryPath, ...slicePaths])
    for (const slicePath of slicePaths) {
      rmSync(slicePath, { force: true })
    }
  }

  writeFileSync(stagingInfoPlistPath, infoPlist, 'utf8')

  if (hasIcon) {
    copyFileSync(iconSourcePath, stagingIconDestPath)
  }

  run('/usr/bin/codesign', signing.buildArgs(stagingBundleDir))
  run('/usr/bin/codesign', ['--verify', '--deep', '--strict', stagingBundleDir])

  // Atomic swap into final bundleDir so compilation/signing failures never corrupt an existing bundle.
  let movedOldBundle = false
  if (existsSync(bundleDir)) {
    renameSync(bundleDir, backupBundleDir)
    movedOldBundle = true
  }
  try {
    renameSync(stagingBundleDir, bundleDir)
  } catch (swapErr) {
    if (movedOldBundle && existsSync(backupBundleDir)) {
      renameSync(backupBundleDir, bundleDir)
    }
    throw swapErr
  }
  if (movedOldBundle) {
    rmSync(backupBundleDir, { recursive: true, force: true })
  }

  const now = new Date()
  utimesSync(bundleDir, now, now)

  const tempStampPath = `${stampPath}.tmp-${process.pid}`
  writeFileSync(tempStampPath, JSON.stringify(currentStamp, null, 2) + '\n', 'utf8')
  renameSync(tempStampPath, stampPath)

  console.log(`[computer-helper] Built & signed ${bundleDir} (${archLabel}, ${signing.label})`)
} catch (err) {
  rmSync(stagingBundleDir, { recursive: true, force: true })
  throw err
}
