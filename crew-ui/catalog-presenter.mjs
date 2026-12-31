export function countCatalogGroups(rows) {
  const counts = {
    agents: 0,
    skills: 0,
    tools: 0,
    knowledge: 0,
  }
  if (!Array.isArray(rows)) return counts

  for (const row of rows) {
    const bucket = classifyGroup(row)
    if (typeof bucket === 'string' && Object.hasOwn(counts, bucket)) counts[bucket]++
  }
  return counts
}

function classifyGroup(row) {
  return row?.group ?? null
}

export function countCatalogRoles(rows) {
  const counts = {
    active: 0,
    specialist: 0,
    dormant: 0,
    review: 0,
  }
  if (!Array.isArray(rows)) return counts

  for (const row of rows) {
    const bucket = classifyRole(row)
    if (typeof bucket === 'string' && Object.hasOwn(counts, bucket)) counts[bucket]++
  }
  return counts
}

function classifyRole(row) {
  return row?.lifecycle?.status ?? null
}

const groupLabels = {agents:'Agentes', skills:'Skills', tools:'Herramientas', knowledge:'Conocimiento'}
const roleLabels = {active:'Activo', specialist:'Especialista', dormant:'Dormido', review:'Revisar solapamiento'}
const roleTones = {active:'ok', specialist:'soft', dormant:'', review:'warn'}

function catalogActivity(events) {
  const tools = new Map()
  const references = new Map()
  for (const call of events) {
    if (call.type !== 'tool') continue
    tools.set(call.action, (tools.get(call.action) ?? 0) + 1)
    const paths = new Set()
    for (const path of call.crew ?? []) {
      const marker = path.lastIndexOf('/.crew/')
      if (marker !== -1) paths.add(path.slice(marker + '/.crew/'.length))
      else if (path.startsWith('.crew/')) paths.add(path.slice('.crew/'.length))
    }
    for (const path of paths) {
      const reference = references.get(path) ?? {count:0, latest:null}
      reference.count++
      if (call.sessionId) reference.latest = call
      references.set(path, reference)
    }
  }
  return {tools, references}
}

function factoryCatalogCard({name,path,factory}, clock) {
  const {description,attempts,models,latest} = factory
  return {
    path,name,title:name,description,avatar:true,badge:'Crew Factory',tone:'soft',
    results:attempts + (attempts === 1 ? ' intento registrado' : ' intentos registrados'),
    last:latest?.at ? clock.format(new Date(latest.at)) : '',
    meta:'.crew/' + factory.promptPath,
    promptPreview:factory.promptPreview,customPrompt:factory.customPrompt,promptError:factory.promptError,
    paragraphs:models.length ? ['Modelos registrados · ' + models.join(', ')] : [],
    link:latest ? {label:'Ver actividad · ' + latest.task,href:'#' + new URLSearchParams({ticket:latest.task})} : null,
  }
}

function catalogCard(item, reference, etendo, clock) {
  if (item.factory) return factoryCatalogCard(item,clock)
  const {path, name, group, lifecycle, modified, text = ''} = item
  const avatar = group === 'agents'
  const title = group === 'knowledge' ? text.match(/^# (.+)$/m)?.[1] ?? name : name
  const description = text.match(/^description: *(.*)$/m)?.[1]?.replace(/^(["'])(.*)\1$/, '$2') ?? ''
  const badge = lifecycle ? roleLabels[lifecycle.status] ?? lifecycle.status : ''
  const paragraphs = []
  let last = ''
  let results = ''
  if (lifecycle) {
    const {sessions, schema, starts, passed, failed, measured, tokens, overlap} = lifecycle
    const date = lifecycle.last ? new Date(lifecycle.last) : null
    last = date ? date.toLocaleDateString('es-AR', {day:'numeric', month:'short'}) : 'sin uso'
    results = passed + failed ? passed + ' ok · ' + failed + ' fallas' : 'sin medir'
    paragraphs.push(
      badge + (date ? ' · Último uso ' + date.toLocaleDateString('es-AR') : ''),
      etendo ? 'Sesiones con rol · Etendo AI ' + (sessions - schema) + ' · Schema Forge ' + schema
        : 'Sesiones recientes con actividad · ' + sessions,
      'Crew · ' + starts + ' inicios · ' + passed + ' comandos correctos · ' + failed + ' fallidos',
      measured ? 'Promedio de tokens registrados por sesión · ' + Math.round(tokens / measured).toLocaleString('es-AR') + ' (' + measured + ' sesiones medidas)'
        : 'Consumo por sesión sin datos suficientes',
    )
    if (lifecycle.protected) paragraphs.push('Función protegida. Mantener disponible.')
    if (overlap) paragraphs.push('Comparar con ' + overlap + ' antes de considerar una consolidación.')
  }
  const latest = reference?.latest
  return {
    path, name, title, description, avatar, badge,
    tone: lifecycle ? roleTones[lifecycle.status] ?? '' : '',
    protected: Boolean(lifecycle?.protected),
    sessions: lifecycle ? String(lifecycle.sessions) : '',
    results, last,
    references: group === 'knowledge' ? '' : (reference?.count ?? 0) + ' referencias recientes',
    meta: '.crew/' + path + (modified ? ' · ' + clock.format(new Date(modified)) : ''),
    paragraphs,
    link: latest ? {
      label: 'Última referencia · ' + latest.session + ' · ' + latest.agent,
      href: '#' + new URLSearchParams({ticket:latest.session, session:latest.sessionId}),
    } : null,
    text,
  }
}

export function presentCatalog({items, events, purpose, group, query, role, etendo, clock}) {
  const selectedGroup = Object.hasOwn(groupLabels, group) ? group : 'agents'
  const search = query.trim().toLowerCase()
  const showRoles = selectedGroup === 'agents'
  const showTools = selectedGroup === 'tools'
  const {tools: observed, references} = catalogActivity(events)
  const groupCounts = countCatalogGroups(items)
  const roleCounts = countCatalogRoles(items)
  const groups = Object.entries(groupLabels).map(([key, label]) => ({
    key,
    label: label + ' · ' + (key === 'tools' ? groupCounts.tools + ' locales · ' + observed.size + ' observadas' : groupCounts[key]),
    selected: key === selectedGroup,
  }))
  const roles = [{value:'', label:'Todos'}, ...Object.entries(roleLabels).map(([value, label]) => ({
    value, label:label + ' · ' + roleCounts[value],
  }))]
  const entries = []
  const sleepers = []
  for (const item of items) {
    if (item.group !== selectedGroup || ![item.name, item.text, item.factory?.description, item.factory?.customPrompt, item.factory && 'Crew Factory'].join(' ').toLowerCase().includes(search)) continue
    if (showRoles && role && !search && item.lifecycle?.status !== role) continue
    const cards = showRoles && item.lifecycle?.status === 'dormant' ? sleepers : entries
    cards.push(catalogCard(item, references.get(item.path), etendo, clock))
  }
  const tools = showTools ? [...observed]
    .filter(([name]) => name.toLowerCase().includes(search))
    .sort((a, b) => b[1] - a[1])
    .map(([name, count]) => name + ' · ' + count + ' llamadas') : []
  return {
    purpose, groups, showRoles, roles, entries, sleepers,
    sleepTitle: sleepers.length ? 'Durmiendo' : '',
    sleepHint: sleepers.length ? sleepers.length + (sleepers.length === 1 ? ' agente sin actividad todavía' : ' agentes sin actividad todavía') +
      '. Se despiertan cuando un ticket los necesita.' : '',
    toolsHeading: showTools ? 'Herramientas usadas en las sesiones recientes' : '',
    noTools: showTools && !groupCounts.tools ? 'Sin herramientas locales en .crew/tools.' : '',
    tools,
    empty: entries.length || sleepers.length || showTools ? '' : 'No encontré nada con ese filtro.',
  }
}
