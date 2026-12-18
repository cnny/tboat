import type { Root as HtmlRoot } from 'hast'
import { markdownLineEnding } from 'micromark-util-character'
import type { Construct, State } from 'micromark-util-types'
import rehypeRaw from 'rehype-raw'
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize'
import type {} from 'remark-parse'
import type { Plugin } from 'unified'
import { visit } from 'unist-util-visit'

// CommonMark normally consumes everything up to the next blank line as HTML.
// Parse just the disclosure line as inline Markdown, leaving the following
// lines (including fences and nested lists) to the normal block parser.
const disclosureLine: Construct = {
  concrete: true,
  tokenize(effects, ok, nok) {
    const readLine: State = code => {
      if (code === null || markdownLineEnding(code)) {
        const line = this.sliceSerialize(effects.exit('chunkText'))
        return /^<\/?(?:details|summary)(?=[\s>])/i.test(line) ? ok(code) : nok(code)
      }
      effects.consume(code)
      return readLine
    }
    return code => {
      effects.enter('chunkText', { contentType: 'text' })
      effects.consume(code)
      return readLine
    }
  }
}

export const remarkDetails: Plugin = function () {
  const data = this.data()
  data.micromarkExtensions ??= []
  data.micromarkExtensions.push({ flow: { 60: disclosureLine } }) // '<' at the start of a block
}

const tagNames = [
  ...defaultSchema.tagNames!.filter(tag => tag !== 'source' && tag !== 'picture'),
  'abbr', 'article', 'aside', 'bdi', 'caption', 'cite', 'dfn', 'figcaption', 'figure',
  'footer', 'header', 'mark', 'small', 'time', 'u', 'wbr'
]
const strip = ['script', 'style', 'iframe', 'object', 'embed', 'svg', 'math', 'template', 'textarea']
const htmlTags = new Set([...tagNames, ...strip, 'picture', 'source', 'form', 'button'])
const parseHtml = rehypeRaw()
const sanitizeHtml = rehypeSanitize({
  ...defaultSchema,
  tagNames,
  strip,
  attributes: {
    ...defaultSchema.attributes,
    '*': ['title', 'lang', ['dir', 'ltr', 'rtl', 'auto']],
    a: [['href', /^(?:https?:\/\/|mailto:|#)/i]],
    details: ['open'],
    img: ['alt'],
    input: ['checked'],
    ol: [...defaultSchema.attributes!.ol, 'start', 'reversed'],
    td: ['colSpan', 'rowSpan', 'align'],
    th: ['colSpan', 'rowSpan', 'align', 'scope'],
    time: ['dateTime']
  }
})

export const rehypeSafeHtml: Plugin<[], HtmlRoot> = () => (tree, file) => {
  // HTML cannot create an image request or a local file reference. Keep the
  // original Markdown URLs for react-markdown's existing urlTransform.
  const links = new Map<number, string>()
  const images = new Map<number, string>()
  let hasHtml = false
  visit(tree, (node, index, parent) => {
    if (node.type === 'raw') {
      // Preserve placeholders such as <project> and generic types like List<T>.
      const name = /^<\/?([a-z][\w-]*)>$/i.exec(node.value)?.[1].toLowerCase()
      if (name && !htmlTags.has(name) && parent && index !== undefined) {
        parent.children[index] = { type: 'text', value: node.value }
      } else {
        hasHtml = true
      }
      return
    }
    if (node.type !== 'element') return
    const offset = node.position?.start.offset
    if (offset === undefined) return
    const { href, src } = node.properties
    if (node.tagName === 'a' && typeof href === 'string') links.set(offset, href)
    if (node.tagName === 'img' && typeof src === 'string') images.set(offset, src)
  })
  if (!hasHtml) return

  const safe = sanitizeHtml(parseHtml(tree, file))
  visit(safe, 'element', node => {
    const offset = node.position?.start.offset
    if (offset === undefined) return
    if (node.tagName === 'a' && links.has(offset)) node.properties.href = links.get(offset)
    if (node.tagName === 'img' && images.has(offset)) node.properties.src = images.get(offset)
  })
  return safe
}
