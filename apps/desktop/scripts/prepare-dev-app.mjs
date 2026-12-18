#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { constants, copyFileSync, cpSync, mkdirSync, utimesSync } from 'node:fs'
import path from 'node:path'
import metadata from '../package.json' with { type: 'json' }

// The Dock looks up the bundle on disk for the label and minimized-window badge.
// Electron needs its frameworks inside that bundle. Only the live app code is linked.
if (process.platform === 'darwin') {
  const { default: electron } = await import('electron')
  const { productName } = metadata
  const desktop = path.resolve(import.meta.dirname, '..')
  const source = path.resolve(electron, '../..')
  const contents = path.resolve(desktop, '../../build', productName + '.app', 'Contents')
  const executable = path.join(contents, 'MacOS', productName)
  const resources = path.join(contents, 'Resources')
  mkdirSync(path.dirname(executable), { recursive: true })
  mkdirSync(resources, { recursive: true })
  copyFileSync(electron, executable)
  cpSync(path.join(source, 'Frameworks'), path.join(contents, 'Frameworks'), {
    recursive: true,
    verbatimSymlinks: true,
    mode: constants.COPYFILE_FICLONE
  })
  execFileSync('/bin/ln', ['-sfn', desktop, path.join(resources, 'app')])
  copyFileSync(path.join(desktop, 'build/icon.icns'), path.join(resources, 'TBoat.icns'))

  const plist = path.join(contents, 'Info.plist')
  copyFileSync(path.join(source, 'Info.plist'), plist)
  for (const [key, value] of Object.entries({
    CFBundleName: productName,
    CFBundleDisplayName: productName,
    CFBundleExecutable: productName,
    CFBundleIdentifier: 'com.tboat.desktop.dev',
    CFBundleIconFile: 'TBoat.icns'
  })) {
    execFileSync('/usr/bin/plutil', ['-replace', key, '-string', value, plist])
  }
  // Launch Services checks the outer bundle's modification time for icon changes.
  const now = new Date()
  utimesSync(path.dirname(contents), now, now)
}
