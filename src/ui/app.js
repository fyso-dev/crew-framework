const statuses = {
  scoping: 'Eligiendo archivos', starting: 'Iniciando', active: 'En ejecución', 'awaiting-approval': 'Espera aprobación',
  paused: 'En pausa', interrupted: 'Interrumpida', failed: 'Falló', review: 'Lista para revisar',
  pending: 'Esperando integración', blocked: 'Bloqueada', intervention: 'Requiere intervención', merged: 'Integrada',
}
const stages = { planning: 'planificando', executing: 'escribiendo el código', verifying: 'ejecutando los controles', reviewing: 'en revisión' }
const actions = { approve: 'Aprobar plan e iniciar', pause: 'Pausar', resume: 'Reanudar' }
const states = { done: 'listo', active: 'en curso', failed: 'falló', pending: 'pendiente' }
const kinds = { plan: 'Plan', file: 'Archivo', check: 'Control', review: 'Revisión' }
const $ = id => document.getElementById(id)

let selected = location.hash.slice(1)
let data, task, changes, error, busy = false, painted = ''

function node(tag, props = {}, ...children) {
  const item = document.createElement(tag)
  for (const [name, value] of Object.entries(props)) name in item ? item[name] = value : item.setAttribute(name, value)
  for (const child of children) if (child != null) item.append(child)
  return item
}

async function api(path, method = 'GET') {
  const response = await fetch('/api/tasks' + path, { method, headers: { 'X-Crew-Request': '1' } })
  const body = await response.json().catch(() => null)
  // An expired login can answer with its own page.
  if (!response.ok || !body) throw Object.assign(new Error(body?.error ?? 'No se pudo completar.'), { status: response.status })
  return body
}

function describe({ status, stage, attempt }) {
  const detail = status === 'active' && stages[stage]
  return (statuses[status] ?? status) + (detail ? ', ' + detail : '') + (detail && attempt > 1 ? ' (intento ' + attempt + ')' : '')
}

function renderTasks() {
  const focused = document.activeElement?.dataset?.task
  $('tasks').replaceChildren(...data.tasks.map(row => {
    const button = node('button', { type: 'button', onclick: () => select(row.task) },
      node('span', {}, row.title ?? row.task), node('span', { className: 'soft' }, row.task + ' · ' + describe(row)))
    button.dataset.task = row.task
    if (row.task === selected) button.setAttribute('aria-current', 'true')
    return node('li', {}, button)
  }))
  if (focused) $('tasks').querySelector('[data-task="' + CSS.escape(focused) + '"]')?.focus()
}

function progress(blocks) {
  if (!blocks.length) return null
  const done = blocks.filter(block => block.state === 'done').length
  return node('section', { className: 'progress' },
    node('ul', { className: 'blocks' }, ...blocks.map(block => {
      const label = (kinds[block.kind] ?? block.kind) + (kinds[block.kind] === block.label ? '' : ': ' + block.label) + ', ' + states[block.state]
      return node('li', { className: block.state, title: label, 'aria-label': label }, block.state === 'failed' ? '×' : '')
    })),
    node('p', { className: 'soft' }, done + ' de ' + blocks.length + ' bloques listos'))
}

const maxLines = 5000

function diffView({ diff, truncated }) {
  const all = diff ? diff.replace(/\n$/, '').split('\n') : []
  const lines = all.slice(0, maxLines)
  const kind = line => /^(\+\+\+|---|diff |index |@@)/.test(line) ? 'hunk' : line[0] === '+' ? 'added' : line[0] === '-' ? 'removed' : ''
  return node('section', {}, node('h3', {}, 'Cambios'),
    truncated || all.length > maxLines ? node('p', { className: 'soft' }, 'Se muestra solo el comienzo. Para verlos completos, ejecutá en una terminal: ' + data.command + ' diff ' + selected) : null,
    lines.length ? node('pre', { tabIndex: 0 }, ...lines.map(line => node('span', { className: kind(line) }, line))) : node('p', {}, 'Sin cambios.'))
}

const section = (title, content) => content && node('section', {}, node('h3', {}, title), content)
const bullets = items => items?.length ? node('ul', { className: 'text' }, ...items.map(item => node('li', {}, item))) : null
const plain = text => text ? node('div', { className: 'plain' }, text) : null

function renderDetail() {
  if (!data.tasks.length) {
    return $('detail').replaceChildren(node('h2', {}, 'Todavía no hay tareas'),
      node('p', {}, 'Pedile una a un agente del proyecto o ejecutá en una terminal: ' + data.command + ' request <proyecto.json> <id> "<objetivo>"'))
  }
  if (!task) return $('detail').replaceChildren(error ? node('p', { className: 'notice error' }, error) : 'Cargando…')
  // The buttons keep the task they were drawn for, even if the selection moves.
  const { task: id, action } = task
  const canAct = task.action && (task.action !== 'approve' || data.approvals)
  $('detail').replaceChildren(...[
    node('h2', {}, task.title ?? task.task),
    node('p', { className: 'soft' }, task.task + ' · ' + describe(task)),
    progress(task.blocks),
    error ? node('p', { className: 'notice error', role: 'alert' }, error) : null,
    task.reason && !['review', 'merged', 'awaiting-approval', 'active', 'starting'].includes(task.status)
      ? node('p', { className: 'notice' }, task.reason) : null,
    task.action === 'approve' ? node('p', { className: 'notice' }, data.approvals
      ? 'Al aprobar, aceptás estos archivos, criterios y plan.'
      : 'Revisá los archivos, los criterios y el plan. Para aprobar, ejecutá en una terminal: ' + data.command + ' approve ' + task.task) : null,
    node('div', { className: 'actions' },
      canAct ? node('button', { type: 'button', disabled: busy, className: task.action === 'pause' ? '' : 'primary', onclick: () => act(id, action) }, actions[task.action]) : null,
      task.hasChanges && task.attempt ? node('button', { type: 'button', disabled: busy, onclick: () => showChanges(id) }, changes ? 'Actualizar cambios' : 'Ver cambios') : null,
      /^https:\/\//.test(task.pr) ? node('a', { href: task.pr, target: '_blank', rel: 'noreferrer' }, 'Abrir PR') : null),
    changes ? diffView(changes) : null,
    section('Pedido', plain(task.goal)),
    section('Archivos', bullets(task.files)),
    section('Criterios', bullets(task.criteria)),
    section('Plan', plain(task.plan)),
  ].filter(Boolean))
}

// Repainting only on a change keeps the reader's scroll, selection and focus.
function render() {
  const next = JSON.stringify([data, task, changes, error, busy, selected])
  if (next === painted) return
  painted = next
  renderTasks()
  const focused = $('detail').contains(document.activeElement) ? document.activeElement.textContent : null
  renderDetail()
  if (focused) [...$('detail').querySelectorAll('button')].find(button => button.textContent === focused)?.focus()
}

function select(id) {
  if (id === selected) return
  selected = id
  task = changes = error = undefined
  history.replaceState(null, '', '#' + id)
  render()
  refresh()
}

async function refresh() {
  try {
    data = await api('')
    if (!data.tasks.some(row => row.task === selected)) {
      selected = data.tasks[0]?.task ?? ''
      task = changes = error = undefined
      render()
    }
    const id = selected
    const detail = id ? await api('/' + id) : undefined
    if (id !== selected) return
    task = detail
    $('connection').textContent = data.user
  } catch (failure) {
    $('connection').textContent = failure.status === 403 ? 'Tu usuario no tiene permiso para ver Crew.' : 'Sin conexión con Crew. Reintentando… Si sigue, recargá la página.'
  }
  if (data) render()
}

async function perform(id, work) {
  if (id !== selected || busy) return
  busy = true
  error = undefined
  render()
  try {
    await work()
  } catch (failure) {
    if (id === selected) error = failure.message
  }
  busy = false
  await refresh()
}

const act = (id, action) => perform(id, () => api('/' + id + '/' + action, 'POST'))
const showChanges = id => perform(id, async () => {
  const result = await api('/' + id + '/diff')
  if (id === selected) changes = result
})

while (true) {
  if (!document.hidden && !busy) await refresh()
  await new Promise(resolve => setTimeout(resolve, 2000))
}
