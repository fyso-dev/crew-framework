export function createCatalogController({root, mountCatalog, presentCatalog, isActive, readContext, readGroup, navigateGroup, fetch, schedule, helpers}) {
  let active = false
  let activation = 0
  let loading = false
  let attempted = false
  let items
  let rowSnapshot
  let context
  let toolSnapshot
  let revision = 0
  let painted
  let query = ''
  let role = ''
  let error = ''

  const paint = mountCatalog(root, {
    ...helpers,
    onQuery(value) {
      query = value
      render()
    },
    onRole(value) {
      query = ''
      role = value
      render()
    },
    onGroup(key) {
      query = ''
      navigateGroup(key)
      render()
    },
  })

  function syncContext() {
    const next = readContext()
    if (next.events !== context?.events) {
      const tools = []
      for (const event of next.events) {
        if (event.type === 'tool') tools.push([event.action, event.crew, event.sessionId, event.session, event.agent])
      }
      const snapshot = JSON.stringify(tools)
      if (snapshot !== toolSnapshot) {
        toolSnapshot = snapshot
        revision++
      }
    }
    if (next.purpose !== context?.purpose || next.etendo !== context?.etendo || next.clock !== context?.clock) revision++
    context = next
  }

  function render() {
    if (!active || !isActive() || (!items && !error)) return
    const group = readGroup()
    if (painted?.revision === revision && painted.group === group &&
        painted.query === query && painted.role === role && painted.error === error) return
    const model = items ? presentCatalog({items, ...context, group, query, role}) : null
    paint(model, {query, role, error})
    painted = {revision, group, query, role, error}
  }

  async function refresh() {
    if (!active || !isActive() || loading) return
    loading = true
    attempted = true
    const started = activation
    const current = () => started === activation && active && isActive()
    try {
      const response = await fetch('catalog', {cache:'no-store'})
      if (!response.ok) throw new Error()
      const rows = await response.json()
      if (!Array.isArray(rows)) throw new Error()
      if (current()) {
        const snapshot = JSON.stringify(rows)
        if (rowSnapshot !== snapshot) {
          items = rows
          rowSnapshot = snapshot
          revision++
        }
        error = ''
      }
    } catch {
      if (current()) error = 'No se pudo leer .crew. Reintentando…'
    } finally {
      loading = false
    }
    if (current()) {
      syncContext()
      render()
    } else if (active && started !== activation) {
      return refresh()
    }
  }

  function update() {
    const visible = isActive()
    if (active !== visible) {
      active = visible
      activation++
      attempted = false
    }
    if (!active) return
    syncContext()
    render()
    if (!items && !attempted) return refresh()
  }

  schedule(() => update() ?? refresh(), 15000)
  return {update}
}
