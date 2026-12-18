#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'

const desktop = path.resolve(import.meta.dirname, '..')
const build = path.join(desktop, 'build')
const source = path.join(desktop, 'resources/app-icon.png')
const badge = path.resolve(desktop, '../../packages/design-system/assets/icons/tboat-app-icon.png')

function encodeIco(pngEntries) {
  const count = pngEntries.length
  const header = Buffer.alloc(6 + count * 16)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2) // ICO
  header.writeUInt16LE(count, 4)

  let offset = header.length
  for (let i = 0; i < count; i++) {
    const { size, buffer } = pngEntries[i]
    const entryOffset = 6 + i * 16
    header[entryOffset] = size >= 256 ? 0 : size
    header[entryOffset + 1] = size >= 256 ? 0 : size
    header[entryOffset + 2] = 0
    header[entryOffset + 3] = 0
    header.writeUInt16LE(1, entryOffset + 4) // color planes
    header.writeUInt16LE(32, entryOffset + 6) // bpp
    header.writeUInt32LE(buffer.length, entryOffset + 8)
    header.writeUInt32LE(offset, entryOffset + 12)
    offset += buffer.length
  }

  return Buffer.concat([header, ...pngEntries.map((e) => e.buffer)])
}

mkdirSync(build, { recursive: true })
const icon = sharp(source)
await icon.clone().resize(512).png().toFile(badge)
await icon.clone().resize(1024).png().toFile(path.join(build, 'icon.png'))

const entries = await Promise.all([16, 32, 48, 256].map(async (size) => ({
  size,
  buffer: await icon.clone().resize(size).png().toBuffer()
})))
writeFileSync(path.join(build, 'icon.ico'), encodeIco(entries))

if (process.platform === 'darwin') {
  // The artwork has a narrow transparent margin. Fit the tile to the 824px macOS grid.
  const dock = path.join(build, 'dock-icon.png')
  // The paper is slightly translucent (alpha 250–253). Keep the corners transparent
  // but make the tile opaque so macOS recognizes it as an app icon.
  await icon.resize(832).linear([1, 1, 1, 255 / 250], [0, 0, 0, 0]).extend({
    top: 96, bottom: 96, left: 96, right: 96,
    background: { r: 0, g: 0, b: 0, alpha: 0 }
  }).png().toFile(dock)

  const temp = mkdtempSync(path.join(os.tmpdir(), 'tboat-icons-'))
  const iconset = path.join(temp, 'icon.iconset')
  try {
    mkdirSync(iconset)
    for (const size of [16, 32, 128, 256, 512]) {
      for (const scale of [1, 2]) {
        const name = `icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`
        await sharp(dock).resize(size * scale).toFile(path.join(iconset, name))
      }
    }
    execFileSync('/usr/bin/iconutil', ['-c', 'icns', iconset, '-o', path.join(build, 'icon.icns')])
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}
