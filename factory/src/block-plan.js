const CHECK_NAME = /^[a-z][a-z0-9-]{0,31}$/
const BLOCK_ID = /^[a-z][a-z0-9-]{0,23}$/
const BLOCK_KEYS = ['id', 'goal', 'files', 'criteria', 'needs', 'checks']
const INVALID_PLAN = 'El plan de bloques es inválido'

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasOnlyKeys(value, keys) {
  return isObject(value) && Object.keys(value).every(key => keys.includes(key))
}

function policyRequire(condition, reason) {
  if (!condition) throw new Error(`workflow.blocks ${reason}`)
}

function planRequire(condition, reason) {
  if (!condition) throw new Error(`${INVALID_PLAN}: ${reason}`)
}

// Array.from turns holes into undefined, which every() would otherwise skip.
function isListOf(value, test) {
  return Array.isArray(value) && Array.from(value).every(test)
}

function isCommand(command) {
  return isListOf(command, part => typeof part === 'string' && !part.includes('\0')) &&
    command.length > 0 && command[0].trim() !== ''
}

export function resolveBlocksPolicy(value) {
  policyRequire(isObject(value), 'debe ser un objeto')
  policyRequire(hasOnlyKeys(value, ['maxWorkers', 'maxLaunches', 'checks']), 'tiene campos desconocidos')
  const { maxWorkers = 2, maxLaunches, checks } = value
  policyRequire(maxWorkers === 1 || maxWorkers === 2, 'requiere que maxWorkers sea 1 o 2')
  policyRequire(Number.isInteger(maxLaunches) && maxLaunches >= 2 && maxLaunches <= 20,
    'requiere que maxLaunches sea un entero entre 2 y 20')
  policyRequire(isObject(checks) && Object.keys(checks).length > 0, 'requiere al menos un control en checks')
  const entries = Object.entries(checks)
  policyRequire(entries.every(([name]) => CHECK_NAME.test(name)), 'tiene un nombre de control inválido')
  policyRequire(entries.every(([, command]) => isCommand(command)), 'tiene un comando de control inválido')
  return {
    maxWorkers,
    maxLaunches,
    checks: Object.fromEntries(entries.map(([name, command]) => [name, [...command]]))
  }
}

// Removes up to limit block quote markers and reports how many there were.
function unquote(line, limit = Infinity) {
  let depth = 0
  let rest = line
  while (depth < limit) {
    const quote = /^ {0,3}>[ \t]?/.exec(rest)
    if (!quote) break
    rest = rest.slice(quote[0].length)
    depth++
  }
  return { depth, rest }
}

export function parseBlockPlan(text) {
  const plans = []
  let fence
  let unclosed = false
  for (const line of text.split(/\r\n|\n|\r/)) {
    let quoted = unquote(line, fence?.depth)
    // Leaving its block quote ends a fence, and the line is then read on its own.
    if (fence && quoted.depth < fence.depth) {
      if (fence.lines) unclosed = true
      fence = undefined
      quoted = unquote(line)
    }
    const { depth, rest } = quoted
    const marker = /^ {0,3}(`{3,}|~{3,})([^]*)$/.exec(rest)
    // Only spaces and tabs are fence whitespace: trim() would also drop characters of the info string.
    const info = marker?.[2].replace(/^[ \t]+|[ \t]+$/g, '')
    if (fence) {
      if (marker && marker[1].startsWith(fence.marker) && !info) fence = undefined
      else fence.lines?.push(rest)
    } else if (marker && !(marker[1][0] === '`' && info.includes('`'))) {
      fence = { marker: marker[1], depth }
      if (info === 'crew-blocks') {
        fence.lines = []
        plans.push(fence.lines)
      }
    }
  }
  if (plans.length === 0) {
    // A fence this parser cannot place, such as one on a list marker line, must not fall back to serial.
    if (/^[ \t>]*(?:[-+*]|[0-9]{1,9}[.)])[ \t]+(?:`{3,}|~{3,})[ \t]*crew-blocks[ \t]*$/m.test(text)) throw new Error(INVALID_PLAN)
    return null
  }
  if (plans.length > 1 || unclosed || fence?.lines) throw new Error(INVALID_PLAN)
  let plan
  try {
    plan = JSON.parse(plans[0].join('\n'))
  } catch {
    // The parser message quotes the plan, so it is not propagated.
    throw new Error(INVALID_PLAN)
  }
  // Null means that there is no fence, so a written null cannot stand for a plan.
  if (plan === null) throw new Error(INVALID_PLAN)
  return plan
}

// Path segments as a case and normalization insensitive file system would compare them.
function foldPath(path) {
  // Lowercasing first brings ẞ to ß, so that both expand to ss when uppercased.
  return path.split('/').map(segment =>
    segment.normalize('NFC').toLowerCase().toUpperCase().toLowerCase().normalize('NFC'))
}

function overlaps(left, right) {
  const length = Math.min(left.length, right.length)
  return left.slice(0, length).every((segment, index) => segment === right[index])
}

function validatePlan(raw, { files, criteria, policy }) {
  planRequire(hasOnlyKeys(raw, ['blocks', 'integration']), 'la raíz no es un objeto o tiene campos desconocidos')
  const { blocks, integration } = raw
  planRequire(Array.isArray(blocks), 'blocks debe ser una lista')
  planRequire(blocks.length <= 8, 'admite como máximo 8 bloques')
  const isCriterion = number => Number.isInteger(number) && number >= 1 && number <= criteria.length
  planRequire(isListOf(integration, isCriterion), 'integration debe listar criterios existentes')

  for (const block of blocks) {
    planRequire(hasOnlyKeys(block, BLOCK_KEYS), 'un bloque no es un objeto o tiene campos desconocidos')
    planRequire(typeof block.id === 'string' && BLOCK_ID.test(block.id), 'hay un ID de bloque inválido')
    planRequire(typeof block.goal === 'string' && block.goal.trim() !== '' && block.goal.length <= 2000,
      'cada objetivo debe tener texto y hasta 2000 caracteres')
    planRequire(Array.isArray(block.files) && block.files.length > 0, 'cada bloque necesita al menos un archivo')
    planRequire(isListOf(block.files, file => files.includes(file)), 'hay un archivo fuera de la tarea')
    planRequire(isListOf(block.criteria, isCriterion), 'un bloque debe listar criterios existentes')
    planRequire(Array.isArray(block.needs), 'needs debe ser una lista')
    planRequire(isListOf(block.checks, name => typeof name === 'string' && Object.hasOwn(policy.checks, name)),
      'hay un control desconocido')
  }

  const ids = new Set(blocks.map(block => block.id))
  planRequire(ids.size === blocks.length, 'hay IDs de bloque repetidos')
  planRequire(blocks.every(block => isListOf(block.needs, need => need !== block.id && ids.has(need))),
    'una dependencia no corresponde a otro bloque')

  const owned = []
  for (const block of blocks) {
    for (const file of block.files) {
      const path = foldPath(file)
      planRequire(owned.every(other => other.id === block.id || !overlaps(path, other.path)),
        'dos bloques escriben en la misma ruta o en rutas que se pisan')
      owned.push({ id: block.id, file, path })
    }
  }
  planRequire(files.every(file => owned.some(other => other.file === file)),
    'hay archivos de la tarea sin bloque responsable')

  const covered = new Set([...integration, ...blocks.flatMap(block => block.criteria)])
  planRequire(criteria.every((_, index) => covered.has(index + 1)), 'hay criterios sin cubrir')
}

// Returns the blocks in dependency order along with each one's transitive needs.
function sortBlocks(blocks) {
  const ancestors = new Map()
  const ordered = []
  while (ordered.length < blocks.length) {
    const next = blocks.find(block => !ancestors.has(block.id) && block.needs.every(need => ancestors.has(need)))
    planRequire(next, 'las dependencias forman un ciclo')
    ancestors.set(next.id, new Set(next.needs.flatMap(need => [need, ...ancestors.get(need)])))
    ordered.push(next)
  }
  return { ordered, ancestors }
}

export function resolveBlockPlan(raw, context) {
  const serial = reason => ({ mode: 'serial', reason })
  if (raw === null) return serial('No hay un plan de bloques')
  validatePlan(raw, context)
  const { ordered, ancestors } = sortBlocks(raw.blocks)
  if (ordered.length < 2) return serial('El plan tiene menos de dos bloques')
  // In topological order an earlier block can never depend on a later one.
  const independent = ordered.some((block, index) =>
    ordered.slice(index + 1).some(later => !ancestors.get(later.id).has(block.id)))
  if (!independent) return serial('No hay dos bloques independientes entre sí')
  if (context.policy.maxLaunches < ordered.length) {
    return serial('El presupuesto de lanzamientos no alcanza para todos los bloques')
  }
  return {
    mode: 'parallel',
    blocks: ordered.map(block => ({
      id: block.id,
      goal: block.goal,
      files: [...block.files],
      criteria: [...block.criteria],
      needs: [...block.needs],
      checks: [...block.checks]
    })),
    integration: [...raw.integration]
  }
}
