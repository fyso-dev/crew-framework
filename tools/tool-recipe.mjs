// A tool is a finite transformation of UTF-8 lines. No shell commands,
// regular expressions, imports, file paths or executable model output.
const field = key => typeof key === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(key)
const literal = text => typeof text === 'string' && text.length > 0 && text.length <= 128 && !/[\0\r\n]/.test(text)
const list = (array, check) => Array.isArray(array) && array.length > 0 && array.length <= 16 &&
  new Set(array).size === array.length && array.every(check)
const exact = (object, ...keys) => object && typeof object === 'object' && !Array.isArray(object) &&
  Object.keys(object).length === keys.length && keys.every(key => Object.hasOwn(object,key))
const scalar = value => typeof value === 'string' || typeof value === 'boolean' || value === null ||
  (Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)))

function validStep(step) {
  switch (step?.op) {
    case 'unique': case 'count': case 'sort': return exact(step,'op')
    case 'include': return exact(step,'op','any') && list(step.any,literal)
    case 'pick': return exact(step,'op','keys') && list(step.keys,field)
    case 'where': return exact(step,'op','key','equals') && field(step.key) &&
      (typeof step.equals === 'string' ? literal(step.equals) : scalar(step.equals))
    default: return false
  }
}

export function validateSteps(steps) {
  if (!Array.isArray(steps) || !steps.length || steps.length > 8 || !steps.every(validStep)) {
    throw Error('Expected 1–8 supported line operations')
  }
}

function fields(line, keys) {
  let row
  try { row = JSON.parse(line) } catch { throw Error('Invalid JSON line') }
  if (!row || typeof row !== 'object' || Array.isArray(row) ||
      !keys.every(key => Object.hasOwn(row,key) && scalar(row[key]))) throw Error('Missing or non-scalar field')
  return Object.fromEntries(keys.map(key => [key,row[key]]))
}

export const asText = lines => lines.length ? lines.join('\n') + '\n' : ''
export const maxBytes = 2 * 1024 * 1024

export function transform(steps, lines) {
  validateSteps(steps)
  if (lines.length > 50000) throw Error('Too many input lines')
  for (const step of steps) {
    switch (step.op) {
      case 'include': lines = lines.filter(line => step.any.some(term => line.includes(term))); break
      case 'pick': lines = lines.map(line => JSON.stringify(fields(line,step.keys))); break
      case 'where': lines = lines.filter(line => fields(line,[step.key])[step.key] === step.equals); break
      case 'unique': lines = [...new Set(lines)]; break
      case 'sort': lines = [...lines].sort(); break
      case 'count': {
        const counts = new Map()
        for (const line of lines) counts.set(line,(counts.get(line) ?? 0) + 1)
        lines = [...counts].map(([line,n]) => n + '\t' + line)
        break
      }
    }
    if (Buffer.byteLength(asText(lines)) > maxBytes) throw Error('Tool result too large')
  }
  return lines
}

export function verifyRecipe(spec) {
  if (!exact(spec,'steps','examples')) throw Error('Provide only steps and examples')
  const { steps, examples } = spec
  validateSteps(steps)
  const lines = value => Array.isArray(value) && value.every(item => typeof item === 'string' && !/[\r\n\0]/.test(item))
  if (!Array.isArray(examples) || examples.length < 2 || examples.length > 10) throw Error('Provide 2–10 examples')
  const seen = new Set()
  let changed = false
  for (const pair of examples) {
    if (!exact(pair,'input','output') || !lines(pair.input) || !lines(pair.output)) throw Error('Expected example line arrays')
    const input = asText(pair.input)
    const expected = asText(pair.output)
    if (seen.has(input)) throw Error('Expected distinct example inputs')
    if (asText(transform(steps,pair.input)) !== expected) throw Error('Tool example failed')
    seen.add(input)
    if (input !== expected) changed = true
  }
  if (!changed || !examples.some(pair => pair.output.length)) throw Error('Examples must demonstrate a useful transformation')
  return { steps, tests:examples.length }
}
