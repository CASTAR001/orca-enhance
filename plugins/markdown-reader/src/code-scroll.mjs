// Adapted from OpenCodex code-block-enhancer controls.cjs (MIT).
// Observe only while the block is hovered, focused or being dragged.
export function createCodeScrollbar(dom, block, viewport, pre) {
  const track = dom.createElement('div')
  track.className = 'code-scroll-track'
  track.setAttribute('aria-hidden', 'true')
  const thumb = dom.createElement('div')
  track.append(thumb)
  viewport.append(track)
  const win = dom.defaultView
  if (!win?.ResizeObserver || !win.requestAnimationFrame) return { changed() {}, dispose() {} }
  viewport.dataset.customScroll = ''
  let watching = false, grab, frame = 0
  function draw() {
    frame = 0
    const full = pre.scrollHeight, view = pre.clientHeight, height = track.clientHeight
    const travel = full - view
    const length = Math.min(height, Math.max(22, height * view / (full || 1)))
    track.toggleAttribute('data-overflow', travel > 1)
    thumb.style.height = length + 'px'
    thumb.style.transform = `translateY(${travel > 0 ? pre.scrollTop / travel * (height - length) : 0}px)`
  }
  function schedule() { if (!frame) frame = win.requestAnimationFrame(draw) }
  const resize = new win.ResizeObserver(schedule)
  function start() {
    if (watching) return
    watching = true
    resize.observe(pre)
    if (pre.firstElementChild) resize.observe(pre.firstElementChild)
    pre.addEventListener('scroll', schedule, { passive: true })
    draw()
  }
  function stop() {
    watching = false
    resize.disconnect()
    pre.removeEventListener('scroll', schedule)
    win.cancelAnimationFrame(frame)
    frame = 0
    track.removeAttribute('data-overflow')
  }
  function leave() { if (grab === undefined && !block.matches(':hover, :focus-within')) stop() }
  function drag(event) {
    if (grab === undefined) return
    const offset = event.clientY - track.getBoundingClientRect().top - grab
    pre.scrollTop = offset / Math.max(1, track.clientHeight - thumb.offsetHeight) * (pre.scrollHeight - pre.clientHeight)
  }
  track.onpointerdown = event => {
    if (event.button !== 0) return
    event.preventDefault()
    grab = event.target === thumb ? event.clientY - thumb.getBoundingClientRect().top : thumb.offsetHeight / 2
    track.setPointerCapture(event.pointerId)
    track.dataset.dragging = ''
    start()
    drag(event)
  }
  track.onpointermove = drag
  track.onlostpointercapture = () => { grab = undefined; delete track.dataset.dragging; leave() }
  const blur = event => { if (!block.contains(event.relatedTarget) && !block.matches(':hover') && grab === undefined) stop() }
  block.addEventListener('pointerenter', start)
  block.addEventListener('pointerleave', leave)
  block.addEventListener('focusin', start)
  block.addEventListener('focusout', blur)
  return {
    changed() { if (watching) schedule() },
    dispose() {
      stop()
      block.removeEventListener('pointerenter', start)
      block.removeEventListener('pointerleave', leave)
      block.removeEventListener('focusin', start)
      block.removeEventListener('focusout', blur)
    }
  }
}
