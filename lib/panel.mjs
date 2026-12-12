export const host = window.orca
export function element(tag, text, className) {
  const node = document.createElement(tag)
  if (text != null) node.textContent = text
  if (className) node.className = className
  return node
}
export function button(text, action, disabled = false) {
  const node = element('button', text); node.type = 'button'; node.disabled = disabled
  node.addEventListener('click', action); return node
}
export function choices(label, entries, value, change) {
  const node = element('label', label), select = element('select')
  for (const item of entries) { const option = element('option', item.title); option.value = item.id; select.append(option) }
  select.value = value || ''; select.addEventListener('change', () => change(select.value))
  node.append(select); return node
}
export function definitions(entries) {
  const dl = element('dl')
  for (const [label, value] of entries) {
    const row = element('div'); row.append(element('dt', label), element('dd', value)); dl.append(row)
  }
  return dl
}
export const numeric = value => Number.isFinite(value) ? new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(value) : '—'
export const percent = value => Number.isFinite(value) ? numeric(value * 100) + '%' : '—'
