// An isolated editor receives text, not the document's directory. An optional
// worker may supply verified images. Picking files also works without it.
const formats = ['png', 'jpeg', 'gif', 'webp', 'avif']
const types = formats.map(format => 'image/' + format)
const extension = /\.(?:png|jpe?g|gif|webp|avif)$/i

export function localImagePath(value) {
  if (!value || /^[\\/]{2}/.test(value) || (/^[a-z][\w+.-]*:/i.test(value) && !/^[a-z]:[\\/]/i.test(value))) return
  let path = value.split(/[?#]/, 1)[0].replaceAll('\\', '/')
  try { path = decodeURIComponent(path) } catch { return }
  if (!extension.test(path) || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(path)) return
  return path.replace(/^(?:\.\/)+/, '').normalize('NFC')
}

export function createImages(dom, announce = () => {}) {
  const byName = new Map()
  const urls = new Map()
  const refs = new Map()
  const controller = new AbortController()
  const picker = dom.createElement('input')
  picker.type = 'file'
  picker.accept = types.join(',')
  picker.multiple = true
  picker.hidden = true
  let selected
  let disposed = false

  function show(slot, src, alt, title, fallback) {
    const img = dom.createElement('img')
    img.alt = alt
    if (title) img.title = title
    img.decoding = 'async'
    img.loading = 'lazy'
    img.addEventListener('error', () => {
      if (disposed || img.parentNode !== slot) return
      slot.replaceChildren(fallback)
      announce('图片无法解码，请检查图片格式。')
    }, { once: true })
    slot.replaceChildren(img)
    img.src = src
  }

  function local(path, alt, title) {
    const name = path.split('/').at(-1)
    const paths = byName.get(name) ?? new Map()
    byName.set(name, paths)
    const slots = paths.get(path) ?? []
    paths.set(path, slots)
    const slot = dom.createElement('span')
    const button = dom.createElement('button')
    button.type = 'button'
    button.className = 'pick-image'
    button.textContent = '选择配图 · ' + (alt || name)
    button.title = path + '\n可多选，仅匹配本页同名图片'
    button.addEventListener('click', () => {
      if (disposed) return
      selected = path
      picker.click()
    })
    slot.append(button)
    slots.push({ slot, button, alt, title })
    return slot
  }

  function fill(path, file) {
    if (disposed || !file || !types.includes(file.type)) return false
    const slots = byName.get(path.split('/').at(-1))?.get(path)
    if (!slots?.some(({ slot, button }) => button.parentNode === slot)) return false
    const src = URL.createObjectURL(file)
    if (urls.has(path)) URL.revokeObjectURL(urls.get(path))
    urls.set(path, src)
    for (const { slot, button, alt, title } of slots) show(slot, src, alt, title, button)
    return true
  }

  picker.addEventListener('change', () => {
    if (!selected || disposed) return
    const files = new Map()
    for (const file of picker.files) {
      const name = file.name.normalize('NFC')
      if (byName.has(name)) files.set(name, files.has(name) ? null : file)
    }
    let matched = 0
    for (const [name, file] of files) {
      const paths = byName.get(name)
      // A shared basename is ambiguous. Only fill the clicked path, and
      // never guess between two different files selected with the same name.
      const path = paths.size === 1 ? paths.keys().next().value : selected
      if (paths.has(path) && fill(path, file)) matched++
    }
    if (matched < picker.files.length) announce('部分图片未匹配。请核对文件名和格式，同名图片请分别选择。')
    picker.value = ''
    selected = undefined
  })

  function render(value, alt, title, web) {
    const fallback = dom.createElement('span')
    fallback.className = 'unavailable-resource'
    fallback.textContent = alt ? '[图片 · ' + alt + ']' : '[图片]'
    if (web) {
      const link = dom.createElement('a')
      link.href = web.href
      link.rel = 'noreferrer noopener'
      link.textContent = (alt || '外部图片') + ' ↗'
      link.title = '在浏览器中打开图片 · ' + web.host
      return link
    }
    const path = localImagePath(value)
    if (path) {
      const ref = value.split(/[?#]/, 1)[0]
      if (!/^(?:[\\/]|[a-z]:)/i.test(path) && ref.length <= 512) refs.set(path, ref)
      return local(path, alt, title)
    }
    if (/^data:image\/(?:png|jpeg|gif|webp|avif);base64,[a-z0-9+/]+={0,2}$/i.test(value)) {
      const slot = dom.createElement('span')
      fallback.title = '内嵌图片无法显示'
      show(slot, value, alt, title, fallback)
      return slot
    }
    fallback.title = '此图片请切回 Orca 原生视图查看'
    return fallback
  }

  function dispose() {
    disposed = true
    controller.abort()
    refs.clear()
    byName.clear()
    for (const url of urls.values()) URL.revokeObjectURL(url)
    urls.clear()
  }

  function start(loader, source) {
    if (loader && refs.size) {
      loader(source, refs, fill, controller.signal).catch(() => {
        // The existing file picker remains available on unavailable hosts or timeout.
      })
    }
  }
  return { render, dispose, start, get picker() { return byName.size ? picker : null } }
}
