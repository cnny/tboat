import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  classifyLocalAttachmentKind,
  inferAttachmentImageMime,
  isVisionImageAttachment,
  normalizeImageDataUrl,
  resolveVisionImageMime
} from '../src/shared/attachments.js'
import { buildCodexInput } from '../src/main/agents/codex-adapter.js'
import { buildAcpPromptBlocks } from '../src/main/agents/agy-adapter.js'
import type { LocalAttachment, PromptMentionRef } from '../src/shared/types.js'

test('shared attachment helpers classify pasted/dropped local image files accurately', () => {
  // Exact regression case: Feishu/Lark copied JPEG backed by a local cache file path
  const larkImg = {
    name: 'img_v3_0218g_ee789cf9-6275-408d-b14a-c4ab4a29b17g.jpg',
    path: '/Users/demo/Library/Application Support/LarkShell/sdk_storage/abc/resources/images/img_v3_0218g_ee789cf9.jpg',
    mimeType: 'image/jpeg'
  }
  assert.equal(classifyLocalAttachmentKind(larkImg), 'image')
  assert.equal(inferAttachmentImageMime(larkImg), 'image/jpeg')
  assert.equal(isVisionImageAttachment({ ...larkImg, kind: 'file' }), true)
  assert.equal(resolveVisionImageMime(larkImg), 'image/jpeg')

  // Finder file with uppercase extension and missing MIME
  const finderImg = { name: 'BANNER.JPG', path: '/Users/demo/Desktop/BANNER.JPG', mimeType: '' }
  assert.equal(classifyLocalAttachmentKind(finderImg), 'image')
  assert.equal(inferAttachmentImageMime(finderImg), 'image/jpeg')
  assert.equal(isVisionImageAttachment({ ...finderImg, kind: 'image' }), true)

  // Extensionless image file with image MIME
  const noExtImg = { name: 'clipboard-item', path: '/tmp/clipboard-item', mimeType: 'image/png' }
  assert.equal(classifyLocalAttachmentKind(noExtImg), 'image')
  assert.equal(isVisionImageAttachment({ ...noExtImg, kind: 'file' }), true)

  // SVG is previewable in UI as 'image', but NOT a raster vision image for LLM image inputs
  const svgFile = { name: 'logo.svg', path: '/tmp/logo.svg', mimeType: 'image/svg+xml' }
  assert.equal(classifyLocalAttachmentKind(svgFile), 'image')
  assert.equal(isVisionImageAttachment({ ...svgFile, kind: 'image' }), false)

  // Non-browser / non-vision formats and ordinary files stay 'file'
  assert.equal(
    classifyLocalAttachmentKind({ name: 'photo.heic', path: '/tmp/photo.heic', mimeType: 'image/heic' }),
    'file'
  )
  assert.equal(
    isVisionImageAttachment({ kind: 'file', name: 'photo.heic', path: '/tmp/photo.heic', mimeType: 'image/heic' }),
    false
  )
  assert.equal(
    classifyLocalAttachmentKind({ name: 'spec.pdf', path: '/tmp/spec.pdf', mimeType: 'application/pdf' }),
    'file'
  )
  assert.equal(classifyLocalAttachmentKind({ name: '.png', path: '/tmp/.png', mimeType: '' }), 'file')

  // Data URL normalization fixes octet-stream prefix from Finder files with empty File.type
  assert.equal(
    normalizeImageDataUrl('data:application/octet-stream;base64,AAAA', 'image/jpeg'),
    'data:image/jpeg;base64,AAAA'
  )
  assert.equal(
    normalizeImageDataUrl('data:;base64,BBBB', 'image/png'),
    'data:image/png;base64,BBBB'
  )
  assert.equal(
    normalizeImageDataUrl('data:image/webp;base64,CCCC', 'image/webp'),
    'data:image/webp;base64,CCCC'
  )
})

test('buildCodexInput sends raster image attachments as localImage even when legacy kind is file', () => {
  const cwd = '/tmp/project'
  const attachments: LocalAttachment[] = [
    {
      id: 'att-1',
      path: '/Users/demo/LarkShell/img_v3_0218g_ee789cf9.jpg',
      name: 'img_v3_0218g_ee789cf9.jpg',
      kind: 'file',
      mimeType: 'image/jpeg'
    },
    {
      id: 'att-2',
      path: 'assets/hero.png',
      name: 'hero.png',
      kind: 'image'
    }
  ]

  const input = buildCodexInput(cwd, 'Redesign this banner', attachments)

  assert.deepEqual(
    input.filter((item) => item.type === 'localImage'),
    [
      { type: 'localImage', path: path.resolve('/Users/demo/LarkShell/img_v3_0218g_ee789cf9.jpg') },
      { type: 'localImage', path: path.resolve(cwd, 'assets/hero.png') }
    ]
  )
  assert.equal(
    input.some((item) => item.type === 'mention'),
    false,
    'Local image attachments must not be sent as Codex mention items'
  )
  const textItem = input.find((item) => item.type === 'text')
  assert.equal(textItem?.text, 'Redesign this banner')
})

test('buildCodexInput puts local file attachments and file/folder mentions into text context instead of dropped mention items', () => {
  const cwd = '/tmp/project'
  const attachments: LocalAttachment[] = [
    {
      id: 'att-pdf',
      path: '/tmp/specs/campaign-brief.pdf',
      name: 'campaign-brief.pdf',
      kind: 'file',
      mimeType: 'application/pdf'
    },
    {
      id: 'att-svg',
      path: 'brand/logo.svg',
      name: 'logo.svg',
      kind: 'image',
      mimeType: 'image/svg+xml'
    }
  ]
  const mentions: PromptMentionRef[] = [
    { kind: 'file', id: 'f1', label: 'fc_10.tpl', path: 'framework/application/tpl/fc_10.tpl' },
    { kind: 'folder', id: 'd1', label: 'assets', path: 'assets' },
    { kind: 'plugin', id: 'figma', label: 'Figma', uri: 'plugin://figma' },
    { kind: 'app', id: 'notion', label: 'Notion', uri: 'app://notion' }
  ]

  const input = buildCodexInput(cwd, 'Check these files', attachments, undefined, mentions)

  // Only native connector/plugin/app mentions should use Codex's `mention` input type
  assert.deepEqual(
    input.filter((item) => item.type === 'mention'),
    [
      { type: 'mention', name: 'Figma', path: 'plugin://figma' },
      { type: 'mention', name: 'Notion', path: 'app://notion' }
    ]
  )
  assert.equal(input.some((item) => item.type === 'localImage'), false)

  const textItem = input.find((item) => item.type === 'text')
  const fullText = String(textItem?.text ?? '')
  assert.match(fullText, /^Check these files/)
  assert.ok(fullText.includes(path.resolve(cwd, 'framework/application/tpl/fc_10.tpl')))
  assert.ok(fullText.includes(path.resolve(cwd, 'assets')))
  assert.ok(fullText.includes(path.resolve('/tmp/specs/campaign-brief.pdf')))
  assert.ok(fullText.includes(path.resolve(cwd, 'brand/logo.svg')))

  // Attachment-only turn has no stray leading blank lines
  const emptyTextInput = buildCodexInput(cwd, '', [attachments[0]!])
  const emptyTextValue = String(emptyTextInput.find((item) => item.type === 'text')?.text ?? '')
  assert.equal(emptyTextValue.startsWith('\n'), false)
  assert.ok(emptyTextValue.includes(path.resolve('/tmp/specs/campaign-brief.pdf')))
})

test('buildAcpPromptBlocks inlines raster images regardless of legacy kind and avoids inlining SVG as image block', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tboat-attachments-test-'))
  try {
    const jpgPath = path.join(tmpDir, 'banner.jpg')
    const svgPath = path.join(tmpDir, 'icon.svg')
    await writeFile(jpgPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
    await writeFile(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8')

    const blocks = await buildAcpPromptBlocks({
      cwd: tmpDir,
      text: 'Inspect assets',
      attachments: [
        { id: 'img-1', path: jpgPath, name: 'banner.jpg', kind: 'file', mimeType: 'image/jpeg' },
        { id: 'svg-1', path: svgPath, name: 'icon.svg', kind: 'image', mimeType: 'image/svg+xml' }
      ],
      knownCommandNames: new Set(),
      allowResourceLinks: false
    })

    const imageBlocks = blocks.filter((b) => b.type === 'image')
    assert.equal(imageBlocks.length, 1)
    assert.equal(imageBlocks[0]?.mimeType, 'image/jpeg')
    assert.equal(imageBlocks[0]?.data, Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64'))

    const combinedText = blocks
      .filter((b) => b.type === 'text')
      .map((b) => String(b.text ?? ''))
      .join('\n')
    assert.ok(combinedText.includes(svgPath), 'SVG attachment should fall back to text file note')
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})
