export function mountCatalog(root, actions) {
  if (!root || typeof root.querySelector !== 'function') throw new Error('Se requiere una raíz con querySelector')
  const lookup = id => {
    const node = root.querySelector('#' + id)
    if (!node) throw new Error('Falta el nodo #' + id)
    return node
  }
  const nodes = {
    purpose: lookup('catalog-purpose'),
    controls: lookup('catalog-controls'),
    search: lookup('catalog-search'),
    roleSummary: lookup('role-summary'),
    roleFilter: lookup('role-filter'),
    list: lookup('catalog-list'),
  }
  const {element, mascot, icon, parseMarkdown, buildMarkdown} = actions
  const buttons = new Map()

  bind(nodes, actions)
  return (model, state = {}) => paint(nodes, model, state)

  function bind(nodes, actions) {
    nodes.search.addEventListener('input', () => actions.onQuery(nodes.search.value))
    nodes.roleFilter.addEventListener('change', () => actions.onRole(nodes.roleFilter.value))
    nodes.controls.addEventListener('click', event => {
      const key = event.target.closest('button[data-group]')?.dataset.group
      if (key) actions.onGroup(key)
    })
  }

  function paint(nodes, model, {query, role, error}) {
    if (query !== undefined && nodes.search.value !== query) nodes.search.value = query
    if (!model) {
      if (error) nodes.list.textContent = error
      return
    }
    nodes.purpose.textContent = model.purpose
    const groups = model.groups.map(group => {
      let button = buttons.get(group.key)
      if (!button) {
        button = element('button')
        button.type = 'button'
        button.dataset.group = group.key
        buttons.set(group.key, button)
      }
      if (button.textContent !== group.label) button.textContent = group.label
      button.setAttribute('aria-pressed', String(group.selected))
      return button
    })
    if (groups.length !== nodes.controls.children.length ||
        groups.some((button, index) => button !== nodes.controls.children[index])) {
      nodes.controls.replaceChildren(...groups)
    }
    nodes.roleSummary.hidden = !model.showRoles
    if (model.showRoles) {
      const selection = role ?? nodes.roleFilter.value
      nodes.roleFilter.replaceChildren(...model.roles.map(option => {
        const node = element('option', option.label)
        node.value = option.value
        return node
      }))
      nodes.roleFilter.value = selection
    }
    if (error) {
      nodes.list.textContent = error
      return
    }
    const opened = new Set(Array.from(
      nodes.list.querySelectorAll('details[open][data-path]'),
      details => details.dataset.path,
    ))
    const entries = model.entries.map(card => entry(card, false, opened.has(card.path)))
    if (model.sleepers.length) {
      const sleep = element('section', undefined, 'card sleep')
      const head = element('div', undefined, 'sleep-head')
      head.append(element('h2', model.sleepTitle), element('span', model.sleepHint, 'muted'))
      const chips = element('div', undefined, 'chips')
      chips.append(...model.sleepers.map(card => entry(card, true, opened.has(card.path))))
      sleep.append(head, chips)
      entries.push(sleep)
    }
    if (model.noTools) entries.push(element('p', model.noTools, 'muted'))
    if (model.toolsHeading) entries.push(element('h3', model.toolsHeading))
    for (const tool of model.tools) entries.push(element('p', tool, 'muted'))
    if (model.empty) entries.push(element('p', model.empty, 'muted'))
    nodes.list.replaceChildren(...entries)
  }

  function entry(card, chip, open) {
    const details = element('details', undefined, chip ? 'chip' : 'crew-card')
    details.dataset.path = card.path
    const summary = element('summary')
    if (chip) {
      summary.append(mascot(card.name, 24, true), card.name)
    } else {
      const top = element('span', undefined, 'sum-top')
      const names = element('span')
      const pills = element('span', undefined, 'pills')
      if (card.badge) pills.append(element('span', card.badge, 'pill sm ' + card.tone))
      if (card.protected) {
        const guard = element('span', undefined, 'pill line')
        guard.append(icon(['M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6z'], 10), 'Protegido')
        pills.append(guard)
      }
      names.append(element('span', card.title || card.name, 'sum-name'), pills)
      if (card.avatar) top.append(mascot(card.name, 48))
      top.append(names)
      summary.append(top)
      if (card.description) summary.append(element('span', card.description, 'desc'))
      const foot = element('span', undefined, 'sum-foot')
      if (card.sessions) {
        const sessions = element('span')
        sessions.append(element('b', card.sessions), ' sesiones')
        foot.append(sessions)
      }
      for (const text of [card.results, card.last, card.references]) {
        if (text) foot.append(element('span', text))
      }
      foot.append(element('span', undefined, 'more'))
      summary.append(foot)
    }
    const content = element('div', undefined, 'body')
    content.append(element('small', card.meta))
    for (const paragraph of card.paragraphs) content.append(element('p', paragraph))
    if (card.link) {
      const link = element('a', card.link.label, 'session-link')
      link.href = card.link.href
      content.append(link)
    }
    if (card.promptPreview) {
      if (card.promptError) content.append(element('p',card.promptError,'flow-reason'))
      content.append(element('p','Editá el archivo Markdown indicado arriba para personalizar este rol. Los cambios se aplican a nuevas ejecuciones.'))
      if (card.customPrompt) content.append(element('h4','Instrucciones del proyecto'),element('pre',card.customPrompt,'factory-prompt'))
      const prompt = element('details')
      prompt.append(element('summary','Ver prompt del agente'),element('pre',card.promptPreview,'factory-prompt'))
      content.append(prompt)
    }
    if (card.text) {
      const body = element('div', undefined, 'markdown')
      let rendered = false
      details.ontoggle = () => {
        if (!details.open || rendered) return
        body.append(...parseMarkdown(card.text).map(node => buildMarkdown(node)))
        rendered = true
      }
      content.append(body)
    }
    details.append(summary, content)
    details.open = open
    return details
  }
}
