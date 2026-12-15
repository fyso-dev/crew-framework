// Operator chat helpers for the vendored Deep Chat component (vendor/deep-chat). Inlined into the page like
// markdown.mjs (the CSP only allows the page's own script), so every top-level name must stay unique there.
export const chatRoles = {me:'Tú', operator:'Operador', note:'Aviso'}
export const chatKind = message => message.me ? 'me' : message.note ? 'note' : 'operator'

// Stored message -> Deep Chat message. Operator replies and notices go through its Markdown renderer
// (raw HTML stays off); the user's own text is shown as typed.
export const chatMessage = message => ({role:{me:'user', operator:'ai', note:'note'}[chatKind(message)], text:message.text})

export const chatMaxLength = 4000

// Everything the widget is configured with. Plain properties on the element: nothing is read from attributes,
// so the component never builds code from strings and the CSP needs no 'unsafe-eval'.
export function chatOptions() {
  const bubble = extra => ({bubble:{maxWidth:'92%', padding:'6px 10px', borderRadius:'12px', fontSize:'13px', lineHeight:'1.45', ...extra}})
  return {
    chatStyle: {width:'100%', height:'100%', border:'1px solid var(--fy-line, #ddd)', borderRadius:'12px', backgroundColor:'var(--fy-surface, #fff)', fontFamily:'inherit'},
    messageStyles: {default: {
      user: bubble({backgroundColor:'var(--fy-accent, #5b3df5)', color:'#fff'}),
      ai: bubble({backgroundColor:'var(--fy-accent-soft, #e0d0ff)', color:'inherit'}),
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

/** Rows for one response. `turn` is the server's bounded record, or undefined for a message stored before details existed.
 * A missing piece is stated as missing; no total, quota or cost is ever computed. */
export function turnRows(turn, {pending = false} = {}) {
  if (!turn) return {tools:[], toolsNote:'Sin detalles registrados para esta respuesta (anterior a esta función).', usage:[], usageNote:'Sin uso de tokens informado.'}
  const tools = (Array.isArray(turn.tools) ? turn.tools : []).filter(tool => tool && typeof tool.name === 'string').map(tool => [tool.name.slice(0, 80), toolStatusLabels[tool.status] ?? toolStatusLabels.unknown])
  const more = Number.isInteger(turn.more) && turn.more > 0 ? turn.more : 0
  const toolsNote = tools.length || more ? (more ? '+' + more + ' llamadas más no listadas.' : '') : pending ? 'Aún no se observan herramientas.' : 'Sin herramientas observadas.'
  const labels = [['input', 'Entrada'], ['output', 'Salida'], ['cacheCreation', 'Caché creada'], ['cacheRead', 'Caché leída']]
  const usage = labels.filter(([key]) => Number.isSafeInteger(turn.usage?.[key])).map(([key, label]) => [label, tokenFormat.format(turn.usage[key])])
  return {tools, toolsNote, usage, usageNote:usage.length ? '' : pending ? 'Claude informa los tokens al terminar la respuesta.' : 'Sin uso de tokens informado.'}
}

/** Short label tying a disclosure to its response: time and the start of the answer. */
export function turnLabel(message, at = '') {
  const time = /^\d{4}-\d\d-\d\dT(\d\d:\d\d)/.exec(at)?.[1]
  const preview = String(message.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 60)
  return 'Respuesta' + (time ? ' · ' + time : '') + (preview ? ' — ' + preview : '')
}
