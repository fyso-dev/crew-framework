// Operator chat helpers for the vendored Deep Chat component (vendor/deep-chat). Inlined into the page like
// markdown.mjs (the CSP only allows the page's own script), so every top-level name must stay unique there.
export const chatRoles = {me:'Tú', operator:'Operador', note:'Aviso'}
export const chatKind = message => message.me ? 'me' : message.note ? 'note' : 'operator'

// Stored message -> Deep Chat message. Operator replies and notices go through its Markdown renderer
// (raw HTML stays off); the user's own text is shown as typed.
export const chatMessage = message => ({role:{me:'user', operator:'ai', note:'note'}[chatKind(message)], text:message.text})

export const chatMaxLength = 4000

/** One compact line about what a turn did, from observed tools only. Names go in code spans so Markdown cannot restyle them; anything else is left out. */
export function activityText(turn, {pending = false} = {}) {
  const head = pending ? 'Actividad en curso' : 'Actividad'
  if (!turn && !pending) return head + ' · sin registro para esta respuesta'
  const tools = (Array.isArray(turn?.tools) ? turn.tools : []).filter(tool => tool && typeof tool.name === 'string')
  const calls = tools.length + (Number.isInteger(turn?.more) && turn.more > 0 ? turn.more : 0)
  if (!calls) return [head, pending ? 'todavía sin herramientas observadas' : 'sin herramientas observadas', pending ? '' : chatDuration(turn.ms)].filter(Boolean).join(' · ')
  const safe = name => /^[A-Za-z0-9_.:-]{1,80}$/.test(name)
  const count = calls + (calls === 1 ? ' herramienta' : ' herramientas')
  // A running turn names only the call in flight, so the line changes when the work does, not on every poll.
  if (pending) {
    const running = tools.findLast(tool => tool.status === 'pending' && safe(tool.name))
    return [head, running ? 'ejecutando `' + running.name + '`' : '', count + (calls === 1 ? ' observada' : ' observadas')].filter(Boolean).join(' · ')
  }
  const names = [...new Set(tools.map(tool => tool.name).filter(safe))]
  const listed = names.slice(0, 3).map(name => '`' + name + '`').join(', ') + (names.length > 3 ? ' y más' : '')
  const failed = tools.filter(tool => tool.status === 'error').length
  return [head, count + (listed ? ': ' + listed : ''), failed ? failed + ' con error' : '', chatDuration(turn.ms)].filter(Boolean).join(' · ')
}

export const activityMessage = (turn, options) => ({role:'activity', text:activityText(turn, options)})

/** Deep Chat messages of the thread: each reply is preceded by its own activity line; a running turn ends with one. */
export function chatStream(messages, pending = null) {
  const stream = messages.flatMap(item => chatKind(item) === 'operator' ? [activityMessage(item.turn), chatMessage(item)] : [chatMessage(item)])
  if (pending) stream.push(chatMessage({me:true, text:pending.text}), activityMessage(pending, {pending:true}))
  return stream
}

// Everything the widget is configured with. Plain properties on the element: nothing is read from attributes,
// so the component never builds code from strings and the CSP needs no 'unsafe-eval'.
export function chatOptions() {
  const bubble = extra => ({bubble:{maxWidth:'92%', padding:'6px 10px', borderRadius:'12px', fontSize:'13px', lineHeight:'1.45', ...extra}})
  return {
    chatStyle: {width:'100%', height:'100%', border:'1px solid var(--fy-line, #ddd)', borderRadius:'12px', backgroundColor:'var(--fy-surface, #fff)', fontFamily:'inherit'},
    messageStyles: {default: {
      user: bubble({backgroundColor:'var(--fy-accent, #5b3df5)', color:'#fff'}),
      ai: bubble({backgroundColor:'var(--fy-accent-soft, #e0d0ff)', color:'inherit'}),
      activity: bubble({backgroundColor:'transparent', color:'var(--fy-mute, #666)', fontSize:'11px', padding:'0 4px'}),
      note: bubble({backgroundColor:'transparent', color:'var(--fy-mute, #666)', fontStyle:'italic', border:'1px dashed var(--fy-line, #ddd)', fontSize:'12px'}),
    }},
    textInput: {characterLimit:chatMaxLength, placeholder:{text:'Mensaje para Crew…'},
      styles:{container:{borderRadius:'18px', border:'1px solid var(--fy-line, #ccc)', padding:'6px 12px', fontSize:'13px'}}},
    inputAreaStyle: {padding:'8px', borderTop:'1px solid var(--fy-line, #ddd)'},
    displayLoadingBubble: true,
    scrollButton: true,
    remarkable: {html:false, breaks:true, linkTarget:'_blank'},
    errorMessages: {displayServiceErrorMessages:true, overrides:{default:'No se pudo enviar el mensaje.'}},
  }
}

// Width of the chat pane. The pane sits in the third grid column; `fixed` is everything else in the row that is not the main
// column or the chat (sidebar 220 + two 24px gaps + 2 x 24px page padding), and `mainMin` is what the main content keeps.
export const chatWidthRange = {min:260, def:300, max:640, mainMin:360, fixed:316, step:24, bigStep:96}
export const chatWidthKey = project => 'crew.operator.width.' + project

/** Smallest and largest width the chat may take at this viewport width: the main column never drops under `mainMin`
 * (but the chat never drops under `min`, even on a narrow desktop window). */
export function chatWidthLimits(viewport) {
  const {min, max, mainMin, fixed} = chatWidthRange
  const room = Number.isFinite(viewport) ? viewport - fixed - mainMin : max
  return {min, max:Math.max(min, Math.min(max, Math.floor(room)))}
}

/** Stored or dragged value -> a usable width. Anything that is not a finite number falls back to the default. */
export function clampChatWidth(value, viewport) {
  const {min, max} = chatWidthLimits(viewport)
  const number = typeof value === 'number' || (typeof value === 'string' && value.trim() !== '') ? Number(value) : NaN
  return Math.round(Math.min(max, Math.max(min, Number.isFinite(number) ? number : chatWidthRange.def)))
}

/** Next width for a key on the separator. The chat is on the right, so ArrowLeft makes it wider. null: not a resize key. */
export function chatWidthForKey(key, current, viewport, big = false) {
  const {min, max} = chatWidthLimits(viewport), {step, bigStep, def} = chatWidthRange
  const delta = big ? bigStep : step
  if (key === 'ArrowLeft' || key === 'ArrowUp') return clampChatWidth(current + delta, viewport)
  if (key === 'ArrowRight' || key === 'ArrowDown') return clampChatWidth(current - delta, viewport)
  if (key === 'Home') return min
  if (key === 'End') return max
  if (key === 'Enter' || key === 'Escape') return clampChatWidth(def, viewport)
  return null
}

/** Rows of the collapsed "Detalles" panel. Only values the page or the server really has; a missing one is shown as unknown. */
export function chatDetails({project = '', cwd = '', ticket = '', session = '', sessions = null, messages = []}) {
  const known = value => value || 'sin dato'
  return [
    ['Proyecto', known(project)],
    ['Directorio', known(cwd)],
    ['Contexto', ticket ? 'Ticket ' + ticket : 'Proyecto (sin ticket seleccionado)'],
    ['Sesión actual', session ? session : 'Aún no hay sesión'],
    ['Sesiones de Claude', Number.isInteger(sessions) ? String(sessions) : 'sin dato'],
    ['Mensajes guardados', messages.filter(item => item.me).length + ' tuyos · ' + messages.filter(item => !item.me).length + ' del operador'],
  ]
}

// Per-response details (tools the CLI reported, tokens it reported). Rendered by the page with textContent only, beside the chat.
export const toolStatusLabels = {ok:'correcta', error:'con error', pending:'en curso', unknown:'sin resultado observado'}
export const maxTurnRows = 20
const tokenFormat = new Intl.NumberFormat('es')

export function chatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1000) return Math.round(ms) + ' ms'
  if (ms < 60000) return new Intl.NumberFormat('es', {maximumFractionDigits:1}).format(Math.floor(ms / 100) / 10) + ' s'
  return Math.floor(ms / 60000) + ' min ' + Math.floor(ms / 1000) % 60 + ' s'
}

/** Rows for one response. `turn` is the server's bounded record, or undefined for a message stored before details existed.
 * A missing piece is stated as missing. The only total is the sum of the turn's own reported counters, which do not overlap,
 * and only when input and output were both reported; no quota or cost is ever computed. `now` adds the running time of pending calls. */
export function turnRows(turn, {pending = false, now} = {}) {
  if (!turn) return {tools:[], since:[], toolsNote:'Sin detalles registrados para esta respuesta (anterior a esta función).', usage:[], usageNote:'Sin uso de tokens informado.', elapsed:'', stats:''}
  const listed = (Array.isArray(turn.tools) ? turn.tools : []).filter(tool => tool && typeof tool.name === 'string')
  const since = listed.map(tool => tool.status === 'pending' && Number.isSafeInteger(tool.at) ? tool.at : null)
  const tools = listed.map((tool, index) => {
    const ms = Number.isInteger(tool.ms) ? tool.ms : since[index] !== null && now !== undefined ? now - since[index] : NaN
    const value = [toolStatusLabels[tool.status] ?? toolStatusLabels.unknown, chatDuration(ms),
      ...(Array.isArray(tool.meta) ? tool.meta.filter(item => typeof item === 'string').slice(0, 4) : [])].filter(Boolean).join(' · ')
    return [tool.name.slice(0, 80), value, ...(typeof tool.crew === 'string' ? [tool.crew] : [])]
  })
  const more = Number.isInteger(turn.more) && turn.more > 0 ? turn.more : 0
  const toolsNote = tools.length || more ? (more ? '+' + more + ' llamadas más no listadas.' : '') : pending ? 'Aún no se observan herramientas.' : 'Sin herramientas observadas.'
  const labels = [['input', 'Entrada'], ['output', 'Salida'], ['cacheCreation', 'Caché creada'], ['cacheRead', 'Caché leída']]
  const reported = labels.filter(([key]) => Number.isSafeInteger(turn.usage?.[key]))
  const usage = reported.map(([key, label]) => [label, tokenFormat.format(turn.usage[key])])
  let total = ''
  if (['input', 'output'].every(key => Number.isSafeInteger(turn.usage?.[key]))) {
    total = tokenFormat.format(reported.reduce((sum, [key]) => sum + turn.usage[key], 0))
    usage.push([reported.length > 2 ? 'Total (entrada + salida + caché)' : 'Total (entrada + salida)', total])
  }
  const elapsed = chatDuration(turn.ms), calls = tools.length + more
  const stats = [calls ? calls + (calls === 1 ? ' herramienta' : ' herramientas') : '', elapsed, total ? total + ' tokens' : ''].filter(Boolean).join(' · ')
  return {tools, since, toolsNote, usage, usageNote:usage.length ? '' : pending ? 'Claude informa los tokens al terminar la respuesta.' : 'Sin uso de tokens informado.', elapsed, stats}
}

/** Short label tying a disclosure to its response: time and the start of the answer. */
export function turnLabel(message, at = '') {
  const time = /^\d{4}-\d\d-\d\dT(\d\d:\d\d)/.exec(at)?.[1]
  const preview = String(message.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 60)
  return 'Respuesta' + (time ? ' · ' + time : '') + (preview ? ' — ' + preview : '')
}

// Keep a thread together even if its root is outside the server's history window.
// Parent pointers never decide execution order. The server owns queue priority.
export function chatJobThreads(jobs) {
  const unique = new Map()
  for (const job of jobs ?? []) if (job && typeof job.id === 'string' && job.id && typeof job.text === 'string') unique.set(job.id, job)
  const groups = new Map()
  for (const job of unique.values()) {
    const seen = new Set([job.id])
    let root = job
    while (root.parentId && unique.has(root.parentId) && !seen.has(root.parentId)) {
      root = unique.get(root.parentId)
      seen.add(root.id)
    }
    const id = job.threadId || root.threadId || (root.parentId && !unique.has(root.parentId) ? root.parentId : root.id)
    if (!groups.has(id)) groups.set(id,[])
    groups.get(id).push(job)
  }
  return [...groups.values()]
}

export const chatJobLabels = {queued:'En cola',running:'En curso',done:'Listo',failed:'Falló',cancelled:'Cancelado'}

export function chatJobActions(status) {
  return status === 'queued' ? ['prioritize','cancel'] : status === 'running' ? ['cancel'] : []
}

// A global root starts an independent request. An explicit reply inherits the
// parent's scope. Never silently send a missing thread's draft to Global.
export function chatJobRequest(text,destination,parentId) {
  if (!parentId && destination.startsWith('task:')) return {text,scope:'thread',task:destination.slice(5)}
  if (!parentId && (destination === 'global' || destination === 'thread')) return {text,scope:destination}
  if (!parentId) throw Error('El hilo ya no está disponible. Elige otro destino.')
  return {text,parentId}
}

export function chatThreadLabel(job) {
  const id = job.threadId || job.id
  return (job.scope === 'global' ? 'Global' : job.task || 'Hilo sin tarea') + ' · #' + id.slice(0,8)
}

export function chatPanelKey(job) {
  return job.scope === 'global' ? 'global' : job.task ? 'task:' + job.task : job.threadId || job.id
}

export function chatRequestAuthor(job) {
  return job.delegated ? 'Operador global' : job.scheduled ? 'Programado' : chatRoles.me
}


// Quote the message, not only the thread ID: several replies can share a thread.
export function chatReplyLabel(job) {
  const text = (job.answer || job.text).trim().replace(/\s+/g,' ')
  const author = job.answer ? 'Operador' : chatRequestAuthor(job)
  return (author === chatRoles.me ? 'En respuesta a tu mensaje' : 'En respuesta a ' + author) +
    ' · «' + text.slice(0,64) + (text.length > 64 ? '…' : '') + '»'
}
