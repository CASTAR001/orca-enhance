// Keep the two columns on either side of a separator at a constant combined width.
export function sizeTable(table, headers, widths) {
  const dom = table.ownerDocument
  const group = dom.createElement('colgroup')
  const cols = headers.map(() => dom.createElement('col'))
  const handles = []
  table.style.setProperty('--column-count', String(cols.length))
  group.append(...cols)
  table.prepend(group)
  function paint() {
    cols.forEach((col, i) => { col.style.width = widths[i] + '%' })
    handles.forEach((handle, i) => {
      handle.setAttribute('aria-valuenow', String(Math.round(widths[i])))
      handle.setAttribute('aria-valuetext', '占表宽 ' + Math.round(widths[i]) + '%')
    })
  }
  headers.slice(0, -1).forEach((cell, i) => {
    const handle = dom.createElement('span')
    handle.className = 'column-divider'
    handle.tabIndex = 0
    handle.setAttribute('role', 'separator')
    handle.setAttribute('aria-orientation', 'vertical')
    handle.setAttribute('aria-label', '调整第 ' + (i + 1) + ' 列宽度')
    handle.title = '拖动调整列宽，也可使用左右方向键'
    let drag
    function resize(left, sum) {
      const min = Math.min(sum / 2, 100 / cols.length / 3, 3600 / Math.max(1, table.getBoundingClientRect().width))
      widths[i] = Math.max(min, Math.min(sum - min, left))
      widths[i + 1] = sum - widths[i]
      paint()
    }
    handle.addEventListener('pointerdown', event => {
      if (event.button !== 0 || drag) return
      const width = table.getBoundingClientRect().width
      if (!width) return
      drag = { id: event.pointerId, x: event.clientX, left: widths[i], sum: widths[i] + widths[i + 1], width }
      handle.setPointerCapture(event.pointerId)
      handle.dataset.dragging = ''
      event.preventDefault()
    })
    handle.addEventListener('pointermove', event => {
      if (drag && drag.id === event.pointerId) resize(drag.left + 100 * (event.clientX - drag.x) / drag.width, drag.sum)
    })
    handle.addEventListener('lostpointercapture', () => { drag = null; delete handle.dataset.dragging })
    handle.addEventListener('keydown', event => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
      event.preventDefault()
      resize(widths[i] + (event.key === 'ArrowLeft' ? -2 : 2), widths[i] + widths[i + 1])
    })
    cell.append(handle)
    handles.push(handle)
  })
  paint()
}
