// Operator chat view helpers. Plain DOM, no framework. Inlined into the page like markdown.mjs
// (the CSP only allows the page's own script), so every top-level name must stay unique there.
export const chatRoles = {me:'Tú', operator:'Operador', note:'Aviso'}
export const chatKind = message => message.me ? 'me' : message.note ? 'note' : 'operator'

// Enter sends, Shift+Enter (or any modifier) keeps the newline. Never while an IME composition is open.
export const chatShouldSend = event => event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey &&
  !event.isComposing && event.keyCode !== 229

// True when the reader is already at (or within `slack` px of) the end, so new text may follow along.
export const chatNearBottom = (box, slack = 48) => box.scrollHeight - box.scrollTop - box.clientHeight <= slack

// Grow the composer with its text up to `max` px, then let it scroll.
export function chatAutosize(input, max = 200) {
  input.style.height = 'auto'
  input.style.height = Math.min(input.scrollHeight, max) + 'px'
}

// Append-only log: messages are only ever pushed, so a ticket already on screen gets just its new
// messages (screen readers announce those, not the whole history). It follows the end only when the
// reader was already there or `follow` forces it (their own send); a ticket switch always starts at the end.
export function createChatView(log, {render = text => [text], doc} = {}) {
  const make = doc ?? document
  let shown = '', count = 0
  const entry = message => {
    const kind = chatKind(message)
    const article = make.createElement('article')
    article.className = 'chat-msg ' + kind
    const who = make.createElement('strong')
    who.className = 'chat-who'
    who.textContent = chatRoles[kind]
    const body = make.createElement('div')
    body.className = 'chat-body'
    if (kind === 'operator') body.append(...render(message.text))
    else body.textContent = message.text
    article.append(who, body)
    return article
  }
  return {
    show(key, messages, {follow = false} = {}) {
      const fresh = key !== shown || messages.length < count
      const stick = fresh || follow || chatNearBottom(log)
      if (fresh) { log.replaceChildren(); count = 0; shown = key }
      if (messages.length > count) log.append(...messages.slice(count).map(entry))
      count = messages.length
      if (stick) log.scrollTop = log.scrollHeight
    },
  }
}
