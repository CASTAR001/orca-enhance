import { sizeTable } from './table-columns.mjs'
import GithubSlugger from 'github-slugger'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { mathFromMarkdown } from 'mdast-util-math'
import { cjkFriendlyExtension } from 'micromark-extension-cjk-friendly'
import { gfm } from 'micromark-extension-gfm'
import { math } from 'micromark-extension-math'
import { createCodeBlock } from './code-block.mjs'
import { createImages, localImagePath } from './images.mjs'

const parser = {
  extensions: [gfm(), math(), cjkFriendlyExtension()],
  mdastExtensions: [gfmFromMarkdown(), mathFromMarkdown()]
}
const alertLabels = new Map(Object.entries({ NOTE: '说明', TIP: '提示', IMPORTANT: '重要', WARNING: '警告', CAUTION: '注意' }))

export function webUrl(value) {
  if (!/^https?:\/\//i.test(value)) return
  try {
    const url = new URL(value)
    if (!url.username && !url.password) return url
  } catch {
    // A malformed URL stays visible as text.
  }
}

// Derive an offline label only when the author used a bare URL as the label.
function linkName(url) {
  const path = url.pathname.split('/').filter(Boolean).map(part => {
    try { return decodeURIComponent(part).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '') }
    catch { return part }
  })
  if (url.host === 'github.com' && path.length === 2 && path.every(part => /^[\w.-]+$/.test(part))) return path.join('/')
  const leaf = (path.at(-1) ?? '').replace(/\.(?:s?html?|aspx?|php|pdf)$/i, '')
  if (!/(?:\p{L}{2}|\p{Script=Han})/u.test(leaf) || /\d{5,}/.test(leaf)) return url.host
  const title = leaf.replace(/[-_]+/g, ' ').trim()
  const letters = Array.from(title)
  if (letters.length <= 36) return `${url.host} · ${title}`
  const prefix = letters.slice(0, 35).join('')
  const lastSpace = prefix.lastIndexOf(' ')
  const short = lastSpace > 0 && letters[35] !== ' ' ? prefix.slice(0, lastSpace) : prefix
  return `${url.host} · ${short.trimEnd()}…`
}

function plainText(node) {
  if (node.type === 'image' || node.type === 'imageReference') return node.alt ?? ''
  return node.value ?? node.children?.map(plainText).join('') ?? ''
}

function frontmatter(source) {
  const block = /^(?:\uFEFF)?---[ \t]*\r?\n([\s\S]*?)^(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/m.exec(source)
  return block?.index === 0 ? { text: source.slice(block[0].length), properties: block[1] } : { text: source }
}

function renderFormula(dom, node) {
  const displayMode = node.type === 'math'
  const element = dom.createElement(displayMode ? 'div' : 'span')
  element.className = displayMode ? 'math-source math-display' : 'math-source'
  element.textContent = node.value
  element.title = '切回 Orca 原生视图查看公式排版'
  return element
}

export function renderDocument(dom, source, { previousBlocks = new Map(), previousTables = new Map(), copyText, announce, loadImages } = {}) {
  const tables = new Map()
  const { text, properties } = frontmatter(source)
  const tree = fromMarkdown(text, parser)
  const definitions = new Map()
  const footnotes = new Map()
  const notes = new Map()
  const slugger = new GithubSlugger()
  const blocks = new Map()
  const restoreScroll = []
  const images = createImages(dom, announce)
  const disposers = [images.dispose]
  const fragment = dom.createDocumentFragment()

  function collect(node) {
    if (node.type === 'definition' && !definitions.has(node.identifier)) definitions.set(node.identifier, node)
    if (node.type === 'footnoteDefinition' && !footnotes.has(node.identifier)) footnotes.set(node.identifier, node)
    node.children?.forEach(collect)
  }
  collect(tree)

  function populate(element, children) {
    for (const child of children) element.append(render(child))
    return element
  }

  function localLink(id, label) {
    const link = dom.createElement('a')
    link.href = `#${encodeURIComponent(id)}`
    link.textContent = label
    return link
  }

  function renderLink(node) {
    const target = node.type === 'link' ? node : definitions.get(node.identifier)
    const href = target?.url ?? ''
    const label = plainText(node)
    const start = text[node.position?.start.offset]
    const isBare = node.type === 'link' && start !== '[' && start !== '<' && /^(?:https?:\/\/|www\.)/i.test(label)
    const cut = isBare ? label.search(/[，。！？；：、）】》」』]/u) : -1
    const tail = cut >= 0 ? label.slice(cut) : ''
    const suffix = tail && href.endsWith(tail) ? tail : ''
    const url = webUrl(suffix ? href.slice(0, -suffix.length) : href)
    if (url || href.startsWith('#')) {
      const link = dom.createElement('a')
      if (url) {
        link.href = url.href
        link.rel = 'noreferrer noopener'
        link.title = target.title ? `${target.title}\n${url.href}` : url.href
      } else {
        let anchor = href.slice(1)
        try { anchor = decodeURIComponent(anchor) } catch { /* Preserve the original identifier. */ }
        link.href = `#${encodeURIComponent(`reader-heading-${anchor}`)}`
      }
      const urlAsLabel = url && node.children.every(child => child.type === 'text') &&
        (isBare || label === href || `http://${label}` === href)
      if (urlAsLabel) link.textContent = linkName(url)
      else populate(link, node.children)
      if (!urlAsLabel && target.title) link.title ||= target.title
      // Keep a linked image's action separate from its enclosing link.
      if (link.querySelector('button.pick-image, a')) {
        const group = dom.createDocumentFragment()
        group.append(...link.childNodes)
        link.textContent = '原链接'
        group.append(' ', link, suffix)
        return group
      }
      if (suffix) {
        const grouped = dom.createDocumentFragment()
        grouped.append(link, suffix)
        return grouped
      }
      return link
    }
    if (localImagePath(href) && node.children.every(child => child.type === 'text')) {
      return images.render(href, label, target.title)
    }
    const unresolved = populate(dom.createElement('span'), node.children)
    unresolved.className = 'unavailable-resource'
    unresolved.title = '此链接可在 Orca 原生视图中处理'
    return unresolved
  }

  function renderFootnote(node) {
    const definition = footnotes.get(node.identifier)
    if (!definition) return dom.createTextNode(text.slice(node.position.start.offset, node.position.end.offset))
    let note = notes.get(node.identifier)
    if (!note) {
      note = { definition, number: notes.size + 1, origins: [] }
      notes.set(node.identifier, note)
    }
    const origin = `reader-note-ref-${note.number}-${note.origins.length + 1}`
    note.origins.push(origin)
    const sup = dom.createElement('sup')
    const link = localLink(`reader-note-${note.number}`, String(note.number))
    link.id = origin
    link.setAttribute('aria-label', `脚注 ${note.number}`)
    sup.append(link)
    return sup
  }

  function renderCode(node) {
    const language = node.lang ?? ''
    const key = `${language}\0${node.value}`
    const instances = blocks.get(key) ?? []
    if (!blocks.has(key)) blocks.set(key, instances)
    const state = previousBlocks.get(key)?.[instances.length] ?? { wrap: true, lines: false, review: false, top: 0, left: 0 }
    instances.push(state)
    const view = createCodeBlock(dom, { source: node.value, language, state, copyText, announce })
    restoreScroll.push(view.restoreScroll)
    disposers.push(view.dispose)
    return view.block
  }

  function renderQuote(node) {
    const quote = dom.createElement('blockquote')
    const [first, ...rest] = node.children
    const initial = first?.type === 'paragraph' ? first.children[0] : undefined
    const marker = initial?.type === 'text' && /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\r?\n|$)/.exec(initial.value)
    if (!marker) return populate(quote, node.children)
    quote.dataset.alert = marker[1].toLowerCase()
    const label = dom.createElement('strong')
    label.textContent = alertLabels.get(marker[1])
    quote.append(label)
    const firstChildren = [{ ...initial, value: initial.value.slice(marker[0].length) }, ...first.children.slice(1)]
    if (firstChildren.length > 1 || firstChildren[0].value) quote.append(render({ ...first, children: firstChildren }))
    return populate(quote, rest)
  }

  function render(node) {
    switch (node.type) {
      case 'text': {
        // CommonMark leaves an unquoted filename with spaces as plain text.
        // Recover only a standalone local image, never code or escaped syntax.
        if (node.value.startsWith('![') && node.position &&
            text.slice(node.position.start.offset, node.position.end.offset) === node.value) {
          const match = /^!\[([^\]\n]*)\]\(([^()\n<>"]+)\)$/.exec(node.value)
          if (match?.[2].includes(' ') && localImagePath(match[2])) return images.render(match[2], match[1])
        }
        return dom.createTextNode(node.value)
      }
      case 'html': return dom.createTextNode(node.value)
      case 'paragraph': return populate(dom.createElement('p'), node.children)
      case 'heading': {
        const heading = populate(dom.createElement(`h${node.depth}`), node.children)
        heading.id = `reader-heading-${slugger.slug(plainText(node))}`
        heading.tabIndex = -1
        return heading
      }
      case 'emphasis': return populate(dom.createElement('em'), node.children)
      case 'strong': return populate(dom.createElement('strong'), node.children)
      case 'delete': return populate(dom.createElement('del'), node.children)
      case 'blockquote': return renderQuote(node)
      case 'thematicBreak': return dom.createElement('hr')
      case 'break': return dom.createElement('br')
      case 'inlineCode': {
        const code = dom.createElement('code')
        code.textContent = node.value
        return code
      }
      case 'code': return renderCode(node)
      case 'list': {
        const list = dom.createElement(node.ordered ? 'ol' : 'ul')
        if (node.ordered) {
          list.start = node.start ?? 1
          const last = list.start + node.children.length - 1
          list.style.setProperty('--marker-digits', String(last).length)
        }
        return populate(list, node.children)
      }
      case 'listItem': {
        const item = dom.createElement('li')
        if (typeof node.checked === 'boolean') {
          const check = dom.createElement('input')
          check.type = 'checkbox'
          check.checked = node.checked
          check.disabled = true
          check.setAttribute('aria-label', node.checked ? '已完成' : '未完成')
          item.className = 'task-list-item'
          item.append(check)
        }
        return populate(item, node.children)
      }
      case 'link':
      case 'linkReference': return renderLink(node)
      case 'image':
      case 'imageReference': {
        const target = node.type === 'image' ? node : definitions.get(node.identifier)
        const src = target?.url ?? ''
        return images.render(src, node.alt ?? '', target?.title, webUrl(src))
      }
      case 'inlineMath':
      case 'math': return renderFormula(dom, node)
      case 'footnoteReference': return renderFootnote(node)
      case 'table': {
        const scroller = dom.createElement('div')
        scroller.className = 'table-scroll'
        scroller.setAttribute('role', 'region')
        scroller.setAttribute('aria-label', '表格')
        const table = dom.createElement('table')
        const head = dom.createElement('thead')
        const body = dom.createElement('tbody')
        node.children.forEach((row, index) => {
          const tr = dom.createElement('tr')
          node.align.forEach((_, column) => {
            const entry = populate(dom.createElement(index ? 'td' : 'th'), row.children[column]?.children || [])
            if (!index) entry.scope = 'col'
            if (node.align[column]) entry.style.textAlign = node.align[column]
            tr.append(entry)
          })
          const group = index ? body : head
          group.append(tr)
        })
        table.append(head, body)
        const headers = Array.from(head.querySelectorAll('th'))
        if (headers.length) {
          const key = JSON.stringify(headers.map(cell => cell.textContent))
          const matches = tables.get(key) ?? []
          const widths = previousTables.get(key)?.[matches.length] ?? headers.map(() => 100 / headers.length)
          matches.push(widths)
          tables.set(key, matches)
          sizeTable(table, headers, widths)
        }
        scroller.append(table)
        return scroller
      }
      case 'definition':
      case 'footnoteDefinition': return dom.createDocumentFragment()
      default: return populate(dom.createDocumentFragment(), node.children ?? [])
    }
  }

  if (properties !== undefined) {
    const details = dom.createElement('details')
    const title = dom.createElement('summary')
    title.textContent = '文档属性'
    const metadata = dom.createElement('pre')
    metadata.textContent = properties
    details.append(title, metadata)
    fragment.append(details)
  }
  populate(fragment, tree.children)
  if (notes.size) {
    const section = dom.createElement('section')
    section.className = 'footnotes'
    const heading = dom.createElement('h2')
    heading.textContent = '脚注'
    const list = dom.createElement('ol')
    const items = []
    // Rendering a note can encounter more references. Map iteration visits each definition once.
    for (const note of notes.values()) {
      const item = populate(dom.createElement('li'), note.definition.children)
      item.id = `reader-note-${note.number}`
      item.tabIndex = -1
      list.append(item)
      items.push({ note, item })
    }
    for (const { note, item } of items) {
      const returns = dom.createElement('span')
      returns.className = 'footnote-returns'
      note.origins.forEach((origin, index) => {
        const link = localLink(origin, note.origins.length > 1 ? `↩${index + 1}` : '↩')
        link.setAttribute('aria-label', `返回脚注 ${note.number} 的引用 ${index + 1}`)
        returns.append(link)
      })
      item.append(returns)
    }
    section.append(heading, list)
    fragment.append(section)
  }
  if (images.picker) fragment.append(images.picker)
  images.start(loadImages, source)
  return { fragment, blocks, tables, restoreScroll, dispose: () => disposers.forEach(dispose => dispose()) }
}
