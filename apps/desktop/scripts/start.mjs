#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process'
import path from 'node:path'
import metadata from '../package.json' with { type: 'json' }

const { productName } = metadata
const desktop = path.resolve(import.meta.dirname, '..')
const mac = process.platform === 'darwin'

if (mac) {
  const helperBuildScript = path.join(import.meta.dirname, 'build-computer-helper.mjs')
  try {
    execFileSync(process.execPath, [helperBuildScript], {
      cwd: desktop,
      stdio: 'inherit'
    })
  } catch (err) {
    console.warn(
      `[start] Warning: incremental Computer Use helper build failed (${err instanceof Error ? err.message : String(err)}). Continuing startup; Computer Use may report helper unavailable.`
    )
  }
}

const executable = mac
  ? path.resolve(desktop, '../../build', productName + '.app', 'Contents/MacOS', productName)
  : (await import('electron')).default
const args = process.argv.slice(2)
if (!mac) args.unshift('.')

const child = spawn(executable, args, { cwd: desktop, stdio: 'inherit' })
for (const signal of ['SIGINT', 'SIGTERM', 'SIGUSR2']) {
  process.on(signal, () => child.kill(signal))
}
child.on('exit', (code, signal) => {
  if (signal) console.error(`${productName} exited with signal ${signal}`)
  process.exitCode = code ?? 1
})
